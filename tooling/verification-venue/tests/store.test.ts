import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  VerificationVenueConfigurationSchema,
  openVenueStore,
  readVenueExternalRecord,
  verificationVenueConfigurationDigest,
  type VenueStore,
  type VenueTransaction,
} from '@stendar/verification-venue';
import { Effect, Exit } from 'effect';
import { afterEach, describe, expect, it, onTestFinished } from 'vitest';
import { isolatedChildEnvironment } from '../../../tests/isolated-home.js';

const packageDirectory = path.resolve(import.meta.dirname, '..');
const firstOpenAt = '2026-10-08T12:00:00.000Z';
const secondOpenAt = '2026-10-08T12:05:00.000Z';
const actionCorrelation = `act_${'a'.repeat(32)}`;

const venueConfiguration = {
  revision: 'verification-venue-config.v1',
  accounts: [
    {
      accountId: 'venue-account-1',
      cash: [{ asset: 'USD', amount: '1000' }],
      holdings: [{ asset: 'VTK', quantity: '5' }],
    },
    {
      accountId: 'venue-account-2',
      cash: [{ asset: 'USD', amount: '250.5' }],
      holdings: [],
    },
  ],
  instruments: [{ baseAsset: 'VTK', quoteAsset: 'USD', bid: '0.99', ask: '1.01' }],
  feePerFill: '0.05',
  maximumFillsPerOrder: 4,
};

const configuredCash = [
  { accountId: 'venue-account-1', asset: 'USD', amount: '1000' },
  { accountId: 'venue-account-2', asset: 'USD', amount: '250.5' },
];
const configuredHoldings = [{ accountId: 'venue-account-1', asset: 'VTK', quantity: '5' }];

const temporaryDirectories: string[] = [];
const openStores: VenueStore[] = [];

afterEach(async () => {
  for (const store of openStores.splice(0)) {
    await Effect.runPromise(store.close());
  }
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

const makeStateDirectory = () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'stendar-verification-venue-'));
  temporaryDirectories.push(directory);
  return directory;
};

const fixedClock = (at: string) => () => new Date(at);

const openStore = async (stateDirectory: string, openedAt = firstOpenAt) => {
  const store = await Effect.runPromise(
    openVenueStore({
      stateDirectory,
      configuration: venueConfiguration,
      clock: fixedClock(openedAt),
    }),
  );
  openStores.push(store);
  return store;
};

const closeStore = async (store: VenueStore) => {
  await Effect.runPromise(store.close());
};

const write = <A>(store: VenueStore, operation: (transaction: VenueTransaction) => A) =>
  Effect.runPromise(store.transaction(operation));

const readRecord = (stateDirectory: string) =>
  Effect.runPromise(readVenueExternalRecord({ stateDirectory }));

const insertOrder = (
  transaction: VenueTransaction,
  { orderRef, submissionOrdinal }: { orderRef: string; submissionOrdinal: number },
) => {
  transaction.execute(
    `INSERT INTO venue_orders (order_ref, submission_ordinal, correlation_id, account_id,
      instrument_id, side, order_type, quantity, limit_price, worst_price, time_in_force,
      status, filled_quantity, accepted_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      orderRef,
      submissionOrdinal,
      actionCorrelation,
      'venue-account-1',
      'VTK-USD',
      'buy',
      'limit',
      '10',
      '1.05',
      null,
      'good_til_cancelled',
      'working',
      '0',
      firstOpenAt,
    ],
  );
};

describe('verification venue store seeding and opens', () => {
  it('seeds the configured cash and holdings on a fresh state directory and records the open with the configuration digest', async () => {
    const stateDirectory = makeStateDirectory();
    await openStore(stateDirectory);

    const record = await readRecord(stateDirectory);

    expect(record.cash).toEqual(configuredCash);
    expect(record.holdings).toEqual(configuredHoldings);
    expect(record.opens).toEqual([
      {
        sequence: 1,
        configurationDigest: verificationVenueConfigurationDigest(
          VerificationVenueConfigurationSchema.parse(venueConfiguration),
        ),
        openedAt: firstOpenAt,
      },
    ]);
  });

  it('keeps a changed stored cash row on reopen with the same configuration and appends a second open', async () => {
    const stateDirectory = makeStateDirectory();
    const first = await openStore(stateDirectory);
    await write(first, (transaction) =>
      transaction.execute('UPDATE venue_cash SET amount = ? WHERE account_id = ? AND asset = ?', [
        '400',
        'venue-account-1',
        'USD',
      ]),
    );
    await closeStore(first);
    await openStore(stateDirectory, secondOpenAt);

    const record = await readRecord(stateDirectory);

    expect(record.cash).toEqual([
      { accountId: 'venue-account-1', asset: 'USD', amount: '400' },
      { accountId: 'venue-account-2', asset: 'USD', amount: '250.5' },
    ]);
    expect(record.holdings).toEqual(configuredHoldings);
    expect(record.opens.map(({ sequence, openedAt }) => ({ sequence, openedAt }))).toEqual([
      { sequence: 1, openedAt: firstOpenAt },
      { sequence: 2, openedAt: secondOpenAt },
    ]);
    expect(new Set(record.opens.map(({ configurationDigest }) => configurationDigest)).size).toBe(
      1,
    );
  });

  it('does not reseed emptied balances while a stored order exists', async () => {
    const stateDirectory = makeStateDirectory();
    const first = await openStore(stateDirectory);
    await write(first, (transaction) => {
      transaction.execute('DELETE FROM venue_cash');
      transaction.execute('DELETE FROM venue_holdings');
      insertOrder(transaction, { orderRef: 'ord-1', submissionOrdinal: 1 });
    });
    await closeStore(first);
    await openStore(stateDirectory, secondOpenAt);

    const record = await readRecord(stateDirectory);

    expect(record.cash).toEqual([]);
    expect(record.holdings).toEqual([]);
  });

  it('reseeds the configured balances when cash, holdings, and orders are all empty', async () => {
    const stateDirectory = makeStateDirectory();
    const first = await openStore(stateDirectory);
    await write(first, (transaction) => {
      transaction.execute('DELETE FROM venue_cash');
      transaction.execute('DELETE FROM venue_holdings');
    });
    await closeStore(first);
    await openStore(stateDirectory, secondOpenAt);

    const record = await readRecord(stateDirectory);

    expect(record.cash).toEqual(configuredCash);
    expect(record.holdings).toEqual(configuredHoldings);
  });
});

describe('verification venue state file', () => {
  it('creates only verification-venue.sqlite in the state directory and leaves other files untouched', async () => {
    const stateDirectory = makeStateDirectory();
    writeFileSync(path.join(stateDirectory, 'product.sqlite'), 'product bytes');
    const store = await openStore(stateDirectory);
    await write(store, (transaction) =>
      store.logRequest(transaction, {
        kind: 'quote',
        correlationId: null,
        request: { instrumentId: 'VTK-USD' },
        outcome: { bid: '0.99', ask: '1.01' },
      }),
    );

    expect(readdirSync(stateDirectory).sort()).toEqual([
      'product.sqlite',
      'verification-venue.sqlite',
    ]);
    expect(readFileSync(path.join(stateDirectory, 'product.sqlite'), 'utf8')).toBe('product bytes');
  });
});

describe('verification venue external record', () => {
  it('shows a request logged inside a committed transaction with its kind, correlation ID, sequence, and payloads', async () => {
    const stateDirectory = makeStateDirectory();
    const store = await openStore(stateDirectory);

    const sequences = await write(store, (transaction) => [
      store.logRequest(transaction, {
        kind: 'submit',
        correlationId: actionCorrelation,
        request: { quantity: '10', side: 'buy' },
        outcome: { accepted: true },
      }),
      store.logRequest(transaction, {
        kind: 'observe',
        correlationId: null,
        request: {},
        outcome: { accounts: 2 },
      }),
    ]);
    const record = await readRecord(stateDirectory);

    expect(sequences).toEqual([1, 2]);
    expect(record.requests).toEqual([
      {
        sequence: 1,
        kind: 'submit',
        correlationId: actionCorrelation,
        request: { quantity: '10', side: 'buy' },
        outcome: { accepted: true },
        recordedAt: firstOpenAt,
      },
      {
        sequence: 2,
        kind: 'observe',
        correlationId: null,
        request: {},
        outcome: { accounts: 2 },
        recordedAt: firstOpenAt,
      },
    ]);
  });

  it('omits a request logged in a transaction that throws', async () => {
    const stateDirectory = makeStateDirectory();
    const store = await openStore(stateDirectory);
    await write(store, (transaction) =>
      store.logRequest(transaction, {
        kind: 'lookup',
        correlationId: 'committed',
        request: {},
        outcome: {},
      }),
    );

    const exit = await Effect.runPromiseExit(
      store.transaction((transaction) => {
        store.logRequest(transaction, {
          kind: 'submit',
          correlationId: 'discarded',
          request: {},
          outcome: {},
        });
        throw new Error('write aborted after logging');
      }),
    );
    const record = await readRecord(stateDirectory);

    expect(Exit.isFailure(exit)).toBe(true);
    expect(record.requests.map(({ correlationId }) => correlationId)).toEqual(['committed']);
  });

  it('rejects a transaction handle used after its transaction ended and stores nothing through it', async () => {
    const stateDirectory = makeStateDirectory();
    const store = await openStore(stateDirectory);
    const ended = await write(store, (transaction) => transaction);

    const exit = await Effect.runPromiseExit(
      store.transaction(() =>
        store.logRequest(ended, {
          kind: 'cancel',
          correlationId: 'stale',
          request: {},
          outcome: {},
        }),
      ),
    );
    const record = await readRecord(stateDirectory);

    expect(Exit.isFailure(exit)).toBe(true);
    expect(record.requests).toEqual([]);
  });

  it('advances the source sequence and submission ordinal only when their transaction commits', async () => {
    const stateDirectory = makeStateDirectory();
    const store = await openStore(stateDirectory);

    const first = await write(store, (transaction) => [
      store.nextSourceSequence(transaction),
      store.nextSourceSequence(transaction),
      store.nextSubmissionOrdinal(transaction),
    ]);
    await Effect.runPromiseExit(
      store.transaction((transaction) => {
        store.nextSourceSequence(transaction);
        store.nextSubmissionOrdinal(transaction);
        throw new Error('write aborted after advancing counters');
      }),
    );
    const second = await write(store, (transaction) => [
      store.nextSourceSequence(transaction),
      store.nextSubmissionOrdinal(transaction),
    ]);

    expect(first).toEqual([1, 2, 1]);
    expect(second).toEqual([3, 2]);
  });

  it('continues the source sequence and submission ordinal after reopen', async () => {
    const stateDirectory = makeStateDirectory();
    const first = await openStore(stateDirectory);
    await write(first, (transaction) => [
      first.nextSourceSequence(transaction),
      first.nextSubmissionOrdinal(transaction),
    ]);
    await closeStore(first);
    const second = await openStore(stateDirectory, secondOpenAt);

    const next = await write(second, (transaction) => [
      second.nextSourceSequence(transaction),
      second.nextSubmissionOrdinal(transaction),
    ]);

    expect(next).toEqual([2, 2]);
  });

  it('returns stored evidence unchanged from the external record', async () => {
    const stateDirectory = makeStateDirectory();
    const store = await openStore(stateDirectory);

    const stored = await write(store, (transaction) =>
      store.storeEvidence(transaction, {
        sourceSequence: store.nextSourceSequence(transaction),
        correlationId: actionCorrelation,
        orderRef: null,
        kind: 'submission_accepted',
        payload: { orderRef: 'ord-1', correlationId: actionCorrelation },
        observedAt: firstOpenAt,
      }),
    );
    const record = await readRecord(stateDirectory);

    expect(record.evidence).toEqual([
      {
        evidenceId: 1,
        sourceSequence: 1,
        correlationId: actionCorrelation,
        orderRef: null,
        kind: 'submission_accepted',
        payload: { orderRef: 'ord-1', correlationId: actionCorrelation },
        observedAt: firstOpenAt,
      },
    ]);
    expect(record.evidence).toEqual([stored]);
  });

  it('stores two evidence items that share one source sequence', async () => {
    const stateDirectory = makeStateDirectory();
    const store = await openStore(stateDirectory);

    await write(store, (transaction) => {
      const sourceSequence = store.nextSourceSequence(transaction);
      for (const status of ['working', 'cancelled'] as const) {
        store.storeEvidence(transaction, {
          sourceSequence,
          correlationId: actionCorrelation,
          orderRef: 'ord-1',
          kind: 'order_status',
          payload: { orderRef: 'ord-1', status, filledQuantity: '6', remainingQuantity: '4' },
          observedAt: firstOpenAt,
        });
      }
    });
    const record = await readRecord(stateDirectory);

    expect(
      record.evidence.map(({ evidenceId, sourceSequence, payload }) => ({
        evidenceId,
        sourceSequence,
        payload,
      })),
    ).toEqual([
      {
        evidenceId: 1,
        sourceSequence: 1,
        payload: {
          orderRef: 'ord-1',
          status: 'working',
          filledQuantity: '6',
          remainingQuantity: '4',
        },
      },
      {
        evidenceId: 2,
        sourceSequence: 1,
        payload: {
          orderRef: 'ord-1',
          status: 'cancelled',
          filledQuantity: '6',
          remainingQuantity: '4',
        },
      },
    ]);
  });

  it('refuses evidence whose payload fails its kind schema and stores nothing from that transaction', async () => {
    const stateDirectory = makeStateDirectory();
    const store = await openStore(stateDirectory);

    const exit = await Effect.runPromiseExit(
      store.transaction((transaction) => {
        store.logRequest(transaction, {
          kind: 'submit',
          correlationId: actionCorrelation,
          request: {},
          outcome: {},
        });
        return store.storeEvidence(transaction, {
          sourceSequence: 1,
          correlationId: actionCorrelation,
          orderRef: null,
          kind: 'fill',
          payload: {
            orderRef: 'ord-1',
            fillRef: 'fil-1',
            quantity: '6.0',
            price: '1.01',
            fee: '0.05',
            feeAsset: 'USD',
          },
          observedAt: firstOpenAt,
        });
      }),
    );
    const record = await readRecord(stateDirectory);

    expect(Exit.isFailure(exit)).toBe(true);
    expect(record.evidence).toEqual([]);
    expect(record.requests).toEqual([]);
  });

  it('reads committed state while the store stays open', async () => {
    const stateDirectory = makeStateDirectory();
    const store = await openStore(stateDirectory);
    await write(store, (transaction) =>
      insertOrder(transaction, { orderRef: 'ord-1', submissionOrdinal: 1 }),
    );

    const before = await readRecord(stateDirectory);
    await write(store, (transaction) =>
      insertOrder(transaction, { orderRef: 'ord-2', submissionOrdinal: 2 }),
    );
    const after = await readRecord(stateDirectory);

    expect(before.orders.map(({ orderRef }) => orderRef)).toEqual(['ord-1']);
    expect(after.orders.map(({ orderRef }) => orderRef)).toEqual(['ord-1', 'ord-2']);
  });
});

describe('verification venue order table constraints', () => {
  it('stores two orders that share one correlation ID', async () => {
    const stateDirectory = makeStateDirectory();
    const store = await openStore(stateDirectory);

    await write(store, (transaction) => {
      insertOrder(transaction, { orderRef: 'ord-1', submissionOrdinal: 1 });
      insertOrder(transaction, { orderRef: 'ord-2', submissionOrdinal: 2 });
    });
    const record = await readRecord(stateDirectory);

    expect(
      record.orders.map(({ orderRef, submissionOrdinal, correlationId }) => ({
        orderRef,
        submissionOrdinal,
        correlationId,
      })),
    ).toEqual([
      { orderRef: 'ord-1', submissionOrdinal: 1, correlationId: actionCorrelation },
      { orderRef: 'ord-2', submissionOrdinal: 2, correlationId: actionCorrelation },
    ]);
  });

  it('fails with VenueStoreError when two orders share one submission ordinal', async () => {
    const stateDirectory = makeStateDirectory();
    const store = await openStore(stateDirectory);

    const error = await Effect.runPromise(
      Effect.flip(
        store.transaction((transaction) => {
          insertOrder(transaction, { orderRef: 'ord-1', submissionOrdinal: 1 });
          insertOrder(transaction, { orderRef: 'ord-2', submissionOrdinal: 1 });
        }),
      ),
    );
    const record = await readRecord(stateDirectory);

    expect(error._tag).toBe('VenueStoreError');
    expect(record.orders).toEqual([]);
  });

  it('fails with VenueStoreError when a fill references no stored order', async () => {
    const stateDirectory = makeStateDirectory();
    const store = await openStore(stateDirectory);

    const error = await Effect.runPromise(
      Effect.flip(
        store.transaction((transaction) =>
          transaction.execute(
            `INSERT INTO venue_fills (fill_ref, order_ref, quantity, price, fee, fee_asset,
              source_sequence, filled_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            ['fil-1', 'ord-missing', '6', '1.01', '0.05', 'USD', 1, firstOpenAt],
          ),
        ),
      ),
    );

    expect(error._tag).toBe('VenueStoreError');
  });
});

describe('verification venue store lifetime', () => {
  it('fails with VenueConfigurationInvalid for an invalid configuration and creates no venue file', async () => {
    const stateDirectory = makeStateDirectory();

    const error = await Effect.runPromise(
      Effect.flip(
        openVenueStore({
          stateDirectory,
          configuration: { ...venueConfiguration, unexpected: true },
          clock: fixedClock(firstOpenAt),
        }),
      ),
    );

    expect(error._tag).toBe('VenueConfigurationInvalid');
    expect(readdirSync(stateDirectory)).toEqual([]);
  });

  it('fails with VenueStoreError when the state directory does not exist and creates nothing', async () => {
    const parentDirectory = makeStateDirectory();

    const error = await Effect.runPromise(
      Effect.flip(
        openVenueStore({
          stateDirectory: path.join(parentDirectory, 'missing'),
          configuration: venueConfiguration,
          clock: fixedClock(firstOpenAt),
        }),
      ),
    );

    expect(error._tag).toBe('VenueStoreError');
    expect(readdirSync(parentDirectory)).toEqual([]);
  });

  it('fails with VenueStoreError and leaves the bytes unchanged when the venue file is not a database', async () => {
    const stateDirectory = makeStateDirectory();
    const venuePath = path.join(stateDirectory, 'verification-venue.sqlite');
    writeFileSync(venuePath, 'not a sqlite database, but long enough to have a header page');

    const error = await Effect.runPromise(
      Effect.flip(
        openVenueStore({
          stateDirectory,
          configuration: venueConfiguration,
          clock: fixedClock(firstOpenAt),
        }),
      ),
    );

    expect(error._tag).toBe('VenueStoreError');
    expect(readFileSync(venuePath, 'utf8')).toBe(
      'not a sqlite database, but long enough to have a header page',
    );
    expect(readdirSync(stateDirectory)).toEqual(['verification-venue.sqlite']);
  });

  it('fails with VenueStoreError when reading a state directory that has no venue file and creates nothing', async () => {
    const stateDirectory = makeStateDirectory();

    const error = await Effect.runPromise(Effect.flip(readVenueExternalRecord({ stateDirectory })));

    expect(error._tag).toBe('VenueStoreError');
    expect(readdirSync(stateDirectory)).toEqual([]);
  });

  it('fails with VenueStoreError for a transaction after close and keeps the closed state readable', async () => {
    const stateDirectory = makeStateDirectory();
    const store = await openStore(stateDirectory);
    await closeStore(store);

    const error = await Effect.runPromise(
      Effect.flip(
        store.transaction((transaction) =>
          store.logRequest(transaction, {
            kind: 'quote',
            correlationId: null,
            request: {},
            outcome: {},
          }),
        ),
      ),
    );
    const record = await readRecord(stateDirectory);

    expect(error._tag).toBe('VenueStoreError');
    expect(record.opens).toHaveLength(1);
    expect(record.requests).toEqual([]);
    expect(readdirSync(stateDirectory)).toEqual(['verification-venue.sqlite']);
  });

  it('recovers after a venue process is killed inside a transaction, keeping committed requests and dropping the interrupted one', async () => {
    const stateDirectory = makeStateDirectory();
    const child = spawn(
      process.execPath,
      [
        '--input-type=module',
        '--eval',
        `
          import { writeSync } from 'node:fs';
          import { Effect } from 'effect';
          import { openVenueStore } from '@stendar/verification-venue';
          const store = await Effect.runPromise(openVenueStore({
            stateDirectory: process.env.VENUE_STATE_DIRECTORY,
            configuration: JSON.parse(process.env.VENUE_CONFIGURATION),
            clock: () => new Date(process.env.VENUE_OPENED_AT),
          }));
          const entry = (correlationId) => ({ kind: 'submit', correlationId, request: {}, outcome: {} });
          await Effect.runPromise(store.transaction((transaction) => store.logRequest(transaction, entry('committed'))));
          await Effect.runPromise(store.transaction((transaction) => {
            store.logRequest(transaction, entry('interrupted'));
            writeSync(1, 'inside transaction\\n');
            for (;;) {}
          }));
        `,
      ],
      {
        cwd: packageDirectory,
        env: {
          ...isolatedChildEnvironment(),
          PATH: process.env.PATH,
          VENUE_STATE_DIRECTORY: stateDirectory,
          VENUE_CONFIGURATION: JSON.stringify(venueConfiguration),
          VENUE_OPENED_AT: firstOpenAt,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    const exited = new Promise<NodeJS.Signals | null>((resolve) => {
      child.once('exit', (_code, signal) => resolve(signal));
    });
    await new Promise<void>((resolve, reject) => {
      let output = '';
      let diagnostics = '';
      onTestFinished(() => {
        child.kill('SIGKILL');
      });
      child.stderr.on('data', (chunk: Buffer) => {
        diagnostics += chunk.toString('utf8');
      });
      child.stdout.on('data', (chunk: Buffer) => {
        output += chunk.toString('utf8');
        if (output.includes('inside transaction')) {
          resolve();
        }
      });
      child.once('exit', () => {
        reject(new Error(`venue child exited before entering its transaction: ${diagnostics}`));
      });
    });
    child.kill('SIGKILL');
    expect(await exited).toBe('SIGKILL');

    await openStore(stateDirectory, secondOpenAt);
    const record = await readRecord(stateDirectory);

    expect(record.requests.map(({ correlationId }) => correlationId)).toEqual(['committed']);
    expect(record.opens.map(({ openedAt }) => openedAt)).toEqual([firstOpenAt, secondOpenAt]);
    expect(readdirSync(stateDirectory)).toEqual(['verification-venue.sqlite']);
  });
});
