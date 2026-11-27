import path from 'node:path';
import { PROVIDER_EVIDENCE_KINDS, type ProviderEvidenceKind } from '@stendar/control/actions';
import { DecimalSchema, canonicalJsonStringify } from '@stendar/control/contracts';
import { EXCHANGE_EVIDENCE_PAYLOADS } from '@stendar/feature-exchange';
import Database from 'better-sqlite3-multiple-ciphers';
import { Data, Effect } from 'effect';
import { z } from 'zod';
import {
  VERIFICATION_VENUE_STATE_FILE,
  VenueConfigurationInvalid,
  VerificationVenueConfigurationSchema,
  verificationVenueConfigurationDigest,
  type VerificationVenueConfiguration,
} from './configuration.js';

export const VENUE_REQUEST_KINDS = ['quote', 'observe', 'submit', 'lookup', 'cancel'] as const;
export const VENUE_CANCELLATION_STATUSES = [
  'rejected',
  'pending',
  'confirmed',
  'irreversible',
] as const;

export type VenueRequestKind = (typeof VENUE_REQUEST_KINDS)[number];

const isVenueRow = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const venueRow = (value: unknown): Readonly<Record<string, unknown>> => {
  if (!isVenueRow(value)) {
    throw new TypeError('the venue database returned a row that is not an object');
  }
  return value;
};

const counterNames = {
  sourceSequence: 'source_sequence',
  submissionOrdinal: 'submission_ordinal',
} as const;

const busyTimeoutMilliseconds = 5_000;

const sqlTextList = (values: readonly string[]): string =>
  values.map((value) => `'${value}'`).join(', ');

const schemaStatements = [
  `CREATE TABLE IF NOT EXISTS venue_opens (
    sequence INTEGER PRIMARY KEY,
    configuration_digest TEXT NOT NULL,
    opened_at TEXT NOT NULL
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS venue_cash (
    account_id TEXT NOT NULL,
    asset TEXT NOT NULL,
    amount TEXT NOT NULL,
    PRIMARY KEY (account_id, asset)
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS venue_holdings (
    account_id TEXT NOT NULL,
    asset TEXT NOT NULL,
    quantity TEXT NOT NULL,
    PRIMARY KEY (account_id, asset)
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS venue_orders (
    order_ref TEXT PRIMARY KEY,
    submission_ordinal INTEGER NOT NULL UNIQUE CHECK (submission_ordinal > 0),
    correlation_id TEXT NOT NULL,
    account_id TEXT NOT NULL,
    instrument_id TEXT NOT NULL,
    side TEXT NOT NULL,
    order_type TEXT NOT NULL,
    quantity TEXT NOT NULL,
    limit_price TEXT,
    worst_price TEXT,
    time_in_force TEXT NOT NULL,
    status TEXT NOT NULL,
    filled_quantity TEXT NOT NULL,
    accepted_at TEXT NOT NULL
  ) STRICT`,
  'CREATE INDEX IF NOT EXISTS venue_orders_correlation_id ON venue_orders (correlation_id)',
  `CREATE TABLE IF NOT EXISTS venue_fills (
    fill_ref TEXT PRIMARY KEY,
    order_ref TEXT NOT NULL REFERENCES venue_orders (order_ref),
    quantity TEXT NOT NULL,
    price TEXT NOT NULL,
    fee TEXT NOT NULL,
    fee_asset TEXT NOT NULL,
    source_sequence INTEGER NOT NULL CHECK (source_sequence >= 0),
    filled_at TEXT NOT NULL
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS venue_cancellations (
    correlation_id TEXT PRIMARY KEY,
    order_ref TEXT,
    status TEXT NOT NULL CHECK (status IN (${sqlTextList(VENUE_CANCELLATION_STATUSES)})),
    cancelled_quantity TEXT,
    requested_at TEXT NOT NULL,
    resolved_at TEXT
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS venue_evidence (
    evidence_id INTEGER PRIMARY KEY,
    source_sequence INTEGER NOT NULL CHECK (source_sequence >= 0),
    correlation_id TEXT NOT NULL,
    order_ref TEXT,
    kind TEXT NOT NULL CHECK (kind IN (${sqlTextList(PROVIDER_EVIDENCE_KINDS)})),
    payload_json TEXT NOT NULL,
    observed_at TEXT NOT NULL
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS venue_requests (
    sequence INTEGER PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN (${sqlTextList(VENUE_REQUEST_KINDS)})),
    correlation_id TEXT,
    request_json TEXT NOT NULL,
    outcome_json TEXT NOT NULL,
    recorded_at TEXT NOT NULL
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS venue_fault_uses (
    fault_index INTEGER PRIMARY KEY CHECK (fault_index >= 0),
    uses INTEGER NOT NULL CHECK (uses > 0)
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS venue_counters (
    name TEXT PRIMARY KEY CHECK (name IN (${sqlTextList(Object.values(counterNames))})),
    value INTEGER NOT NULL CHECK (value >= 0)
  ) STRICT`,
];

const sequenceNumber = z.number().int().nonnegative();
const nullableText = z.string().nullable();
const storedJson = z.string().transform((text): unknown => JSON.parse(text));

const openRow = z
  .object({ sequence: sequenceNumber, configurationDigest: z.string(), openedAt: z.string() })
  .strict();
const cashRow = z
  .object({ accountId: z.string(), asset: z.string(), amount: DecimalSchema })
  .strict();
const holdingRow = z
  .object({ accountId: z.string(), asset: z.string(), quantity: DecimalSchema })
  .strict();
const orderRow = z
  .object({
    orderRef: z.string(),
    submissionOrdinal: sequenceNumber,
    correlationId: z.string(),
    accountId: z.string(),
    instrumentId: z.string(),
    side: z.string(),
    orderType: z.string(),
    quantity: DecimalSchema,
    limitPrice: DecimalSchema.nullable(),
    worstPrice: DecimalSchema.nullable(),
    timeInForce: z.string(),
    status: z.string(),
    filledQuantity: DecimalSchema,
    acceptedAt: z.string(),
  })
  .strict();
const fillRow = z
  .object({
    fillRef: z.string(),
    orderRef: z.string(),
    quantity: DecimalSchema,
    price: DecimalSchema,
    fee: DecimalSchema,
    feeAsset: z.string(),
    sourceSequence: sequenceNumber,
    filledAt: z.string(),
  })
  .strict();
const cancellationRow = z
  .object({
    correlationId: z.string(),
    orderRef: nullableText,
    status: z.enum(VENUE_CANCELLATION_STATUSES),
    cancelledQuantity: DecimalSchema.nullable(),
    requestedAt: z.string(),
    resolvedAt: nullableText,
  })
  .strict();
const evidenceRow = z
  .object({
    evidenceId: sequenceNumber,
    sourceSequence: sequenceNumber,
    correlationId: z.string(),
    orderRef: nullableText,
    kind: z.enum(PROVIDER_EVIDENCE_KINDS),
    payload: storedJson,
    observedAt: z.string(),
  })
  .strict();
const requestRow = z
  .object({
    sequence: sequenceNumber,
    kind: z.enum(VENUE_REQUEST_KINDS),
    correlationId: nullableText,
    request: storedJson,
    outcome: storedJson,
    recordedAt: z.string(),
  })
  .strict();

const faultUseRow = z
  .object({ faultIndex: sequenceNumber, uses: z.number().int().positive() })
  .strict();

const VenueExternalRecordSchema = z
  .object({
    opens: z.array(openRow),
    cash: z.array(cashRow),
    holdings: z.array(holdingRow),
    orders: z.array(orderRow),
    fills: z.array(fillRow),
    cancellations: z.array(cancellationRow),
    evidence: z.array(evidenceRow),
    requests: z.array(requestRow),
    faultUses: z.array(faultUseRow),
  })
  .strict();

export type VenueExternalRecord = z.output<typeof VenueExternalRecordSchema>;
export type VenueEvidenceRecord = z.output<typeof evidenceRow>;

const externalRecordQueries = {
  opens:
    'SELECT sequence, configuration_digest AS configurationDigest, opened_at AS openedAt FROM venue_opens ORDER BY sequence',
  cash: 'SELECT account_id AS accountId, asset, amount FROM venue_cash ORDER BY account_id, asset',
  holdings:
    'SELECT account_id AS accountId, asset, quantity FROM venue_holdings ORDER BY account_id, asset',
  orders: `SELECT order_ref AS orderRef, submission_ordinal AS submissionOrdinal,
      correlation_id AS correlationId, account_id AS accountId, instrument_id AS instrumentId,
      side, order_type AS orderType, quantity, limit_price AS limitPrice,
      worst_price AS worstPrice, time_in_force AS timeInForce, status,
      filled_quantity AS filledQuantity, accepted_at AS acceptedAt
    FROM venue_orders ORDER BY submission_ordinal`,
  fills: `SELECT fill_ref AS fillRef, order_ref AS orderRef, quantity, price, fee,
      fee_asset AS feeAsset, source_sequence AS sourceSequence, filled_at AS filledAt
    FROM venue_fills ORDER BY source_sequence, fill_ref`,
  cancellations: `SELECT correlation_id AS correlationId, order_ref AS orderRef, status,
      cancelled_quantity AS cancelledQuantity, requested_at AS requestedAt,
      resolved_at AS resolvedAt
    FROM venue_cancellations ORDER BY requested_at, correlation_id`,
  evidence: `SELECT evidence_id AS evidenceId, source_sequence AS sourceSequence,
      correlation_id AS correlationId, order_ref AS orderRef, kind,
      payload_json AS payload, observed_at AS observedAt
    FROM venue_evidence ORDER BY evidence_id`,
  requests: `SELECT sequence, kind, correlation_id AS correlationId, request_json AS request,
      outcome_json AS outcome, recorded_at AS recordedAt
    FROM venue_requests ORDER BY sequence`,
  faultUses: 'SELECT fault_index AS faultIndex, uses FROM venue_fault_uses ORDER BY fault_index',
} as const satisfies { readonly [Key in keyof VenueExternalRecord]: string };

export class VenueStoreError extends Data.TaggedError('VenueStoreError')<{
  readonly operation: 'open' | 'transaction' | 'close' | 'read';
  readonly databasePath: string;
  readonly cause: unknown;
}> {}

export type VenueSqlParameter = string | number | bigint | null;

export interface VenueTransaction {
  readonly execute: (sql: string, parameters?: readonly VenueSqlParameter[]) => void;
  readonly queryRows: (
    sql: string,
    parameters?: readonly VenueSqlParameter[],
  ) => readonly Readonly<Record<string, unknown>>[];
}

type EvidencePayloadInput<Kind extends ProviderEvidenceKind> = z.input<
  (typeof EXCHANGE_EVIDENCE_PAYLOADS)[Kind]
>;

export interface VenueStore {
  readonly configuration: VerificationVenueConfiguration;
  readonly transaction: <A>(
    write: (transaction: VenueTransaction) => A,
  ) => Effect.Effect<A, VenueStoreError>;
  readonly nextSourceSequence: (transaction: VenueTransaction) => number;
  readonly nextSubmissionOrdinal: (transaction: VenueTransaction) => number;
  readonly upcomingSubmissionOrdinal: (transaction: VenueTransaction) => number;
  readonly logRequest: (
    transaction: VenueTransaction,
    entry: {
      readonly kind: VenueRequestKind;
      readonly correlationId: string | null;
      readonly request: unknown;
      readonly outcome: unknown;
    },
  ) => number;
  readonly storeEvidence: <Kind extends ProviderEvidenceKind>(
    transaction: VenueTransaction,
    entry: {
      readonly sourceSequence: number;
      readonly correlationId: string;
      readonly orderRef: string | null;
      readonly kind: Kind;
      readonly payload: EvidencePayloadInput<Kind>;
      readonly observedAt: string;
    },
  ) => VenueEvidenceRecord;
  readonly close: () => Effect.Effect<void, VenueStoreError>;
}

const venueDatabasePath = (stateDirectory: string): string =>
  path.join(stateDirectory, VERIFICATION_VENUE_STATE_FILE);

const configureConnection = (database: Database.Database): void => {
  const journalMode: unknown = database.pragma('journal_mode = DELETE', { simple: true });
  if (journalMode !== 'delete') {
    throw new Error(`venue store requires the rollback journal, found ${String(journalMode)}`);
  }
  database.pragma('synchronous = FULL');
  database.pragma('foreign_keys = ON');
  database.pragma(`busy_timeout = ${busyTimeoutMilliseconds}`);
};

const seedConfiguredBalances = (
  database: Database.Database,
  configuration: VerificationVenueConfiguration,
): void => {
  const unseeded: unknown = database
    .prepare(
      `SELECT NOT EXISTS (SELECT 1 FROM venue_cash)
        AND NOT EXISTS (SELECT 1 FROM venue_holdings)
        AND NOT EXISTS (SELECT 1 FROM venue_orders)`,
    )
    .pluck()
    .get();
  if (unseeded !== 1) {
    return;
  }
  const insertCash = database.prepare(
    'INSERT INTO venue_cash (account_id, asset, amount) VALUES (?, ?, ?)',
  );
  const insertHolding = database.prepare(
    'INSERT INTO venue_holdings (account_id, asset, quantity) VALUES (?, ?, ?)',
  );
  for (const account of configuration.accounts) {
    for (const entry of account.cash) {
      insertCash.run(account.accountId, entry.asset, entry.amount);
    }
    for (const entry of account.holdings) {
      insertHolding.run(account.accountId, entry.asset, entry.quantity);
    }
  }
};

const openInitializedDatabase = ({
  databasePath,
  configuration,
  openedAt,
}: {
  readonly databasePath: string;
  readonly configuration: VerificationVenueConfiguration;
  readonly openedAt: string;
}): Database.Database => {
  const database = new Database(databasePath);
  let initialized = false;
  try {
    configureConnection(database);
    database
      .transaction(() => {
        for (const statement of schemaStatements) {
          database.exec(statement);
        }
        const insertCounter = database.prepare(
          'INSERT INTO venue_counters (name, value) VALUES (?, 0) ON CONFLICT (name) DO NOTHING',
        );
        for (const name of Object.values(counterNames)) {
          insertCounter.run(name);
        }
        seedConfiguredBalances(database, configuration);
        database
          .prepare('INSERT INTO venue_opens (configuration_digest, opened_at) VALUES (?, ?)')
          .run(verificationVenueConfigurationDigest(configuration), openedAt);
      })
      .immediate();
    initialized = true;
    return database;
  } finally {
    if (!initialized) {
      database.close();
    }
  }
};

const makeVenueStore = ({
  database,
  databasePath,
  configuration,
  clock,
}: {
  readonly database: Database.Database;
  readonly databasePath: string;
  readonly configuration: VerificationVenueConfiguration;
  readonly clock: () => Date;
}): VenueStore => {
  let activeTransaction: VenueTransaction | undefined;
  const requireActive = (transaction: VenueTransaction): void => {
    if (transaction !== activeTransaction) {
      throw new Error('venue transaction is not active');
    }
  };
  const makeTransaction = (): VenueTransaction => {
    const transaction: VenueTransaction = {
      execute: (sql, parameters = []) => {
        requireActive(transaction);
        database.prepare(sql).run(...parameters);
      },
      queryRows: (sql, parameters = []) => {
        requireActive(transaction);
        return database
          .prepare(sql)
          .all(...parameters)
          .map(venueRow);
      },
    };
    return transaction;
  };
  const nextCounter = (transaction: VenueTransaction, name: string): number => {
    requireActive(transaction);
    return sequenceNumber.parse(
      database
        .prepare('UPDATE venue_counters SET value = value + 1 WHERE name = ? RETURNING value')
        .pluck()
        .get(name),
    );
  };
  const runInTransaction = <A>(write: (transaction: VenueTransaction) => A): A =>
    database
      .transaction(() => {
        const transaction = makeTransaction();
        activeTransaction = transaction;
        try {
          return write(transaction);
        } finally {
          activeTransaction = undefined;
        }
      })
      .immediate();

  return {
    configuration,
    transaction: (write) =>
      Effect.suspend(() => {
        if (!database.open) {
          return Effect.fail(
            new VenueStoreError({
              operation: 'transaction',
              databasePath,
              cause: new Error('venue store is closed'),
            }),
          );
        }
        try {
          return Effect.succeed(runInTransaction(write));
        } catch (cause) {
          return cause instanceof Database.SqliteError
            ? Effect.fail(new VenueStoreError({ operation: 'transaction', databasePath, cause }))
            : Effect.die(cause);
        }
      }),
    nextSourceSequence: (transaction) => nextCounter(transaction, counterNames.sourceSequence),
    nextSubmissionOrdinal: (transaction) =>
      nextCounter(transaction, counterNames.submissionOrdinal),
    upcomingSubmissionOrdinal: (transaction) => {
      requireActive(transaction);
      return sequenceNumber.parse(
        database
          .prepare('SELECT value + 1 FROM venue_counters WHERE name = ?')
          .pluck()
          .get(counterNames.submissionOrdinal),
      );
    },
    logRequest: (transaction, { kind, correlationId, request, outcome }) => {
      requireActive(transaction);
      const result = database
        .prepare(
          `INSERT INTO venue_requests (kind, correlation_id, request_json, outcome_json, recorded_at)
            VALUES (?, ?, ?, ?, ?)`,
        )
        .run(
          kind,
          correlationId,
          canonicalJsonStringify(request),
          canonicalJsonStringify(outcome),
          clock().toISOString(),
        );
      return Number(result.lastInsertRowid);
    },
    storeEvidence: (
      transaction,
      { sourceSequence, correlationId, orderRef, kind, payload, observedAt },
    ) => {
      requireActive(transaction);
      const parsedPayload: unknown = EXCHANGE_EVIDENCE_PAYLOADS[kind].parse(payload);
      const result = database
        .prepare(
          `INSERT INTO venue_evidence
            (source_sequence, correlation_id, order_ref, kind, payload_json, observed_at)
            VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          sourceSequence,
          correlationId,
          orderRef,
          kind,
          canonicalJsonStringify(parsedPayload),
          observedAt,
        );
      return {
        evidenceId: Number(result.lastInsertRowid),
        sourceSequence,
        correlationId,
        orderRef,
        kind,
        payload: parsedPayload,
        observedAt,
      };
    },
    close: () =>
      Effect.try({
        try: () => {
          database.close();
        },
        catch: (cause) => new VenueStoreError({ operation: 'close', databasePath, cause }),
      }),
  };
};

const parseConfiguration = (
  input: unknown,
): Effect.Effect<VerificationVenueConfiguration, VenueConfigurationInvalid> => {
  const result = VerificationVenueConfigurationSchema.safeParse(input);
  return result.success
    ? Effect.succeed(result.data)
    : Effect.fail(new VenueConfigurationInvalid({ reason: 'schema', issues: result.error.issues }));
};

export const openVenueStore = ({
  stateDirectory,
  configuration,
  clock,
}: {
  readonly stateDirectory: string;
  readonly configuration: unknown;
  readonly clock: () => Date;
}): Effect.Effect<VenueStore, VenueConfigurationInvalid | VenueStoreError> =>
  Effect.gen(function* () {
    const parsedConfiguration = yield* parseConfiguration(configuration);
    const databasePath = venueDatabasePath(stateDirectory);
    const openedAt = clock().toISOString();
    const database = yield* Effect.try({
      try: () =>
        openInitializedDatabase({ databasePath, configuration: parsedConfiguration, openedAt }),
      catch: (cause) => new VenueStoreError({ operation: 'open', databasePath, cause }),
    });
    return makeVenueStore({
      database,
      databasePath,
      configuration: parsedConfiguration,
      clock,
    });
  });

const readExternalRecord = (databasePath: string): VenueExternalRecord => {
  const database = new Database(databasePath, { readonly: true, fileMustExist: true });
  try {
    database.pragma(`busy_timeout = ${busyTimeoutMilliseconds}`);
    return database.transaction(() =>
      VenueExternalRecordSchema.parse(
        Object.fromEntries(
          Object.entries(externalRecordQueries).map(([key, sql]) => [
            key,
            database.prepare(sql).all(),
          ]),
        ),
      ),
    )();
  } finally {
    database.close();
  }
};

export const readVenueExternalRecord = ({
  stateDirectory,
}: {
  readonly stateDirectory: string;
}): Effect.Effect<VenueExternalRecord, VenueStoreError> => {
  const databasePath = venueDatabasePath(stateDirectory);
  return Effect.try({
    try: () => readExternalRecord(databasePath),
    catch: (cause) => new VenueStoreError({ operation: 'read', databasePath, cause }),
  });
};
