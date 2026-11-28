import {
  ExecutionUncertain,
  PROVIDER_EVIDENCE_KINDS,
  type ProviderEvidence,
} from '@stendar/control/actions';
import { ObservationBatchSchema, type ObservationBatch } from '@stendar/control/books';
import {
  CONTROL_CURRENCY,
  DecimalSchema,
  addDecimal,
  compareDecimal,
  multiplyDecimal,
  parseDecimal,
  subtractDecimal,
  type Decimal,
} from '@stendar/control/contracts';
import {
  EXCHANGE_EVIDENCE_PAYLOADS,
  ExchangeQuoteSchema,
  exchangeCapabilityDigest,
  exchangeEvidence,
  exchangeInstrumentId,
  type ExchangeExecutionBinding,
  type ExchangeLookupResult,
  type ExchangeOrderRequest,
  type ExchangeQuote,
} from '@stendar/feature-exchange';
import { Effect } from 'effect';
import { z } from 'zod';
import {
  venueCapabilityFacts,
  type VenueConfigurationInvalid,
  type VerificationVenueConfiguration,
} from './configuration.js';
import {
  claimFaultUse,
  claimFirstFault,
  faultsFor,
  type FaultPointKind,
  type FaultTarget,
} from './faults.js';
import {
  VENUE_CANCELLATION_STATUSES,
  openVenueStore,
  type VenueStore,
  type VenueStoreError,
  type VenueTransaction,
} from './store.js';

const executionPosture = 'verification_fixture';
const cancellationCorrelationPattern = /^[^:]+:[0-9]+$/u;
const terminalOrderStatuses: ReadonlySet<string> = new Set([
  'filled',
  'partially_filled_terminal',
  'cancelled',
]);
const zero = parseDecimal('0');

type EvidencePayloads = typeof EXCHANGE_EVIDENCE_PAYLOADS;
type EvidenceKind = keyof EvidencePayloads;
type Instrument = VerificationVenueConfiguration['instruments'][number];
const submissionRejections = [
  'unknown_account',
  'unknown_instrument',
  'price_bound_exceeded',
  'insufficient_cash',
  'insufficient_holdings',
] as const;
type SubmissionRejection = (typeof submissionRejections)[number];
type OrderStatus = z.output<EvidencePayloads['order_status']>['status'];
type CancellationStatus = (typeof VENUE_CANCELLATION_STATUSES)[number];
type PlannedFill = { readonly quantity: Decimal; readonly price: Decimal };
type FillParty = {
  readonly accountId: string;
  readonly side: ExchangeOrderRequest['side'];
  readonly baseAsset: string;
};
type SubmissionDelivery =
  | { readonly kind: 'returned' }
  | { readonly kind: 'failed_before_acceptance' }
  | { readonly kind: 'lost' }
  | { readonly kind: 'delayed'; readonly delayMilliseconds: number };

const storedEvidenceRow = z
  .object({
    kind: z.enum(PROVIDER_EVIDENCE_KINDS),
    payload: z.string().transform((text): unknown => JSON.parse(text)),
    sourceSequence: z.number().int().nonnegative(),
    observedAt: z.string(),
  })
  .strict();

const venueOrderRow = z
  .object({
    orderRef: z.string(),
    submissionOrdinal: z.number().int().positive(),
    correlationId: z.string(),
    accountId: z.string(),
    instrumentId: z.string(),
    side: z.enum(['buy', 'sell']),
    status: z.string(),
    quantity: DecimalSchema,
    filledQuantity: DecimalSchema,
  })
  .strict();

type VenueOrder = z.output<typeof venueOrderRow>;

const venueOrderColumns = `order_ref AS orderRef, submission_ordinal AS submissionOrdinal,
  correlation_id AS correlationId, account_id AS accountId, instrument_id AS instrumentId,
  side, status, quantity, filled_quantity AS filledQuantity`;

const cancellationRow = z
  .object({ orderRef: z.string().nullable(), status: z.enum(VENUE_CANCELLATION_STATUSES) })
  .strict();

const countRow = z.object({ count: z.number().int().nonnegative() }).strict();
const sequenceRow = z.object({ sequence: z.number().int().positive() }).strict();

const balanceRow = z
  .object({ accountId: z.string(), asset: z.string(), value: DecimalSchema })
  .strict();

const submitGenerationRow = z
  .object({
    sequence: z.number().int().positive(),
    recordedAt: z.string(),
    outcome: z.string().transform((text): unknown => JSON.parse(text)),
  })
  .strict();

const evidenceDigestList = z.array(z.string());

const storedOutcomeRow = z
  .object({ outcome: z.string().transform((text): unknown => JSON.parse(text)) })
  .strict();

const cancellationOutcome = z
  .object({ kind: z.string(), evidenceDigests: evidenceDigestList })
  .strict();

const submitGenerationOutcome = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('failed_before_acceptance') }).strict(),
  z
    .object({
      kind: z.literal('deduplicated'),
      evidenceDigests: evidenceDigestList,
    })
    .strict(),
  z
    .object({
      kind: z.literal('rejected'),
      reason: z.enum(submissionRejections),
      evidenceDigests: evidenceDigestList,
    })
    .strict(),
  z
    .object({
      kind: z.literal('accepted'),
      orderRef: EXCHANGE_EVIDENCE_PAYLOADS.submission_accepted.shape.orderRef,
      status: EXCHANGE_EVIDENCE_PAYLOADS.order_status.shape.status,
      evidenceDigests: evidenceDigestList,
    })
    .strict(),
]);

type SubmitGeneration = {
  readonly sequence: number;
  readonly recordedAt: string;
  readonly outcome: z.output<typeof submitGenerationOutcome>;
};

const balanceTables = {
  cash: { table: 'venue_cash', column: 'amount' },
  holding: { table: 'venue_holdings', column: 'quantity' },
} as const;

type BalanceKind = keyof typeof balanceTables;

export interface VerificationVenue {
  readonly binding: ExchangeExecutionBinding;
  readonly close: () => Effect.Effect<void, VenueStoreError>;
}

const evidenceDigests = (evidence: readonly ProviderEvidence[]): readonly string[] =>
  evidence.map(({ digest }) => digest);

const twice = <Item>(items: readonly Item[]): Item[] => items.flatMap((item) => [item, item]);

const sumQuantities = (fills: readonly PlannedFill[]): Decimal =>
  fills.reduce((total, { quantity }) => addDecimal(total, quantity), zero);

const remainingQuantity = (order: VenueOrder): Decimal =>
  subtractDecimal(order.quantity, order.filledQuantity);

const faultTargetOf = (order: VenueOrder): FaultTarget => ({
  instrumentId: order.instrumentId,
  submissionOrdinal: order.submissionOrdinal,
});

const orderParty = (order: VenueOrder): FillParty => ({
  accountId: order.accountId,
  side: order.side,
  baseAsset: order.instrumentId.slice(0, -`-${CONTROL_CURRENCY}`.length),
});

const returnedDelivery: SubmissionDelivery = { kind: 'returned' };
const failedBeforeAcceptanceDelivery: SubmissionDelivery = { kind: 'failed_before_acceptance' };

const deliverSubmission = ({
  evidence,
  delivery,
}: {
  readonly evidence: readonly ProviderEvidence[];
  readonly delivery: SubmissionDelivery;
}): Effect.Effect<readonly ProviderEvidence[], ExecutionUncertain> => {
  switch (delivery.kind) {
    case 'returned':
      return Effect.succeed(evidence);
    case 'failed_before_acceptance':
      return Effect.fail(new ExecutionUncertain({ reason: 'venue_failure_before_acceptance' }));
    case 'lost':
      return Effect.fail(new ExecutionUncertain({ reason: 'venue_response_lost' }));
    case 'delayed':
      return Effect.as(Effect.sleep(delivery.delayMilliseconds), evidence);
    default: {
      const unexpected: never = delivery;
      return unexpected;
    }
  }
};

const restoreEvidence = (row: Readonly<Record<string, unknown>>): ProviderEvidence => {
  const { kind, payload, sourceSequence, observedAt } = storedEvidenceRow.parse(row);
  return exchangeEvidence({
    kind,
    payload: EXCHANGE_EVIDENCE_PAYLOADS[kind].parse(payload),
    sourceSequence,
    observedAt,
    executionPosture,
  });
};

const readEvidence = (
  transaction: VenueTransaction,
  condition: string,
  parameters: readonly string[],
): readonly ProviderEvidence[] =>
  transaction
    .queryRows(
      `SELECT kind, payload_json AS payload, source_sequence AS sourceSequence,
          observed_at AS observedAt
        FROM venue_evidence WHERE ${condition} ORDER BY source_sequence, evidence_id`,
      parameters,
    )
    .map(restoreEvidence);

const readBalance = (
  transaction: VenueTransaction,
  kind: BalanceKind,
  { accountId, asset }: { readonly accountId: string; readonly asset: string },
): Decimal => {
  const { table, column } = balanceTables[kind];
  const [row] = transaction.queryRows(
    `SELECT account_id AS accountId, asset, ${column} AS value FROM ${table}
      WHERE account_id = ? AND asset = ?`,
    [accountId, asset],
  );
  return row === undefined ? zero : balanceRow.parse(row).value;
};

const writeBalance = (
  transaction: VenueTransaction,
  kind: BalanceKind,
  {
    accountId,
    asset,
    value,
  }: { readonly accountId: string; readonly asset: string; readonly value: Decimal },
): void => {
  const { table, column } = balanceTables[kind];
  transaction.execute(
    `INSERT INTO ${table} (account_id, asset, ${column}) VALUES (?, ?, ?)
      ON CONFLICT (account_id, asset) DO UPDATE SET ${column} = excluded.${column}`,
    [accountId, asset, value],
  );
};

const readBalances = (transaction: VenueTransaction, kind: BalanceKind) => {
  const { table, column } = balanceTables[kind];
  return transaction
    .queryRows(
      `SELECT account_id AS accountId, asset, ${column} AS value FROM ${table}
        ORDER BY account_id, asset`,
    )
    .map((row) => balanceRow.parse(row));
};

const priceBound = (order: ExchangeOrderRequest): Decimal =>
  order.orderType === 'limit' ? order.limitPrice : order.worstPrice;

const marketPriceOutsideBound = (order: ExchangeOrderRequest, instrument: Instrument): boolean => {
  if (order.orderType !== 'market') return false;
  return order.side === 'buy'
    ? compareDecimal(instrument.ask, order.worstPrice) === 1
    : compareDecimal(instrument.bid, order.worstPrice) === -1;
};

const fillPrice = (order: ExchangeOrderRequest, instrument: Instrument): Decimal | null => {
  const price = order.side === 'buy' ? instrument.ask : instrument.bid;
  if (order.orderType === 'market') return price;
  const comparison = compareDecimal(price, order.limitPrice);
  const crosses = order.side === 'buy' ? comparison <= 0 : comparison >= 0;
  return crosses ? price : null;
};

const makeBinding = (store: VenueStore, clock: () => Date): ExchangeExecutionBinding => {
  const { configuration } = store;
  const { bindingId } = configuration;
  const capabilityFacts = venueCapabilityFacts(configuration);
  const maximumFeeExposure = multiplyDecimal(
    configuration.feePerFill,
    parseDecimal(String(configuration.maximumFillsPerOrder)),
    'ceiling',
  );

  const requireBinding = (access: { readonly bindingId: string }): void => {
    if (access.bindingId !== bindingId) {
      throw new TypeError(`venue access for binding ${access.bindingId} cannot reach ${bindingId}`);
    }
  };

  const inTransaction = <A>(write: (transaction: VenueTransaction, now: Date) => A) =>
    Effect.orDie(store.transaction((transaction) => write(transaction, clock())));

  const emit = <Kind extends EvidenceKind>(
    transaction: VenueTransaction,
    entry: {
      readonly correlationId: string;
      readonly orderRef: string | null;
      readonly kind: Kind;
      readonly payload: z.input<EvidencePayloads[Kind]>;
      readonly observedAt: string;
    },
    sourceSequence = store.nextSourceSequence(transaction),
  ): ProviderEvidence => {
    const evidence = exchangeEvidence({
      kind: entry.kind,
      payload: entry.payload,
      sourceSequence,
      observedAt: entry.observedAt,
      executionPosture,
    });
    store.storeEvidence(transaction, { ...entry, sourceSequence });
    return evidence;
  };

  const findAccount = (accountId: string) =>
    configuration.accounts.find((account) => account.accountId === accountId);

  const findInstrument = (instrumentId: string) =>
    configuration.instruments.find(
      (instrument) => exchangeInstrumentId(instrument) === instrumentId,
    );

  const selectFaults = <Kind extends FaultPointKind>(point: Kind, target: FaultTarget) =>
    faultsFor({ configuration, ...target, point });

  const readOrder = (transaction: VenueTransaction, orderRef: string): VenueOrder | undefined => {
    const [row] = transaction.queryRows(
      `SELECT ${venueOrderColumns} FROM venue_orders WHERE order_ref = ?`,
      [orderRef],
    );
    return row === undefined ? undefined : venueOrderRow.parse(row);
  };

  const answeredLookups = (
    transaction: VenueTransaction,
    {
      correlationId,
      afterSequence,
    }: { readonly correlationId: string; readonly afterSequence: number },
  ): number => {
    const [row] = transaction.queryRows(
      `SELECT COUNT(*) AS count FROM venue_requests
        WHERE kind = 'lookup' AND correlation_id = ? AND sequence > ?
          AND json_extract(outcome_json, '$.kind') <> 'unavailable'`,
      [correlationId, afterSequence],
    );
    return countRow.parse(row).count;
  };

  const duplicatedForOrder = (
    transaction: VenueTransaction,
    orderRef: string | null,
    evidence: readonly ProviderEvidence[],
  ): readonly ProviderEvidence[] => {
    const order = orderRef === null ? undefined : readOrder(transaction, orderRef);
    if (order === undefined) return evidence;
    const duplicate = claimFirstFault(
      transaction,
      selectFaults('duplicate_observations', faultTargetOf(order)),
    );
    return duplicate === null ? evidence : twice(evidence);
  };

  const duplicatedObservations = (
    transaction: VenueTransaction,
    batch: ObservationBatch,
  ): ObservationBatch => {
    const faultIndex = configuration.faults.findIndex(
      ({ point }) => point.kind === 'duplicate_observations',
    );
    if (faultIndex === -1 || !claimFaultUse(transaction, { faultIndex, limit: 'always' })) {
      return batch;
    }
    return {
      accounts: twice(batch.accounts),
      instruments: twice(batch.instruments),
      cash: twice(batch.cash),
      holdings: twice(batch.holdings),
    };
  };

  const selectSubmitGeneration = (
    transaction: VenueTransaction,
    correlationId: string,
    skipped: ReadonlySet<SubmitGeneration['outcome']['kind']>,
  ): SubmitGeneration | null => {
    const rows = transaction.queryRows(
      `SELECT sequence, recorded_at AS recordedAt, outcome_json AS outcome FROM venue_requests
        WHERE kind = 'submit' AND correlation_id = ? ORDER BY sequence DESC`,
      [correlationId],
    );
    for (const row of rows) {
      const stored = submitGenerationRow.parse(row);
      const outcome = submitGenerationOutcome.parse(stored.outcome);
      if (skipped.has(outcome.kind)) continue;
      return { sequence: stored.sequence, recordedAt: stored.recordedAt, outcome };
    }
    return null;
  };

  const latestSubmitGeneration = (
    transaction: VenueTransaction,
    correlationId: string,
  ): SubmitGeneration | null =>
    selectSubmitGeneration(transaction, correlationId, new Set(['deduplicated']));

  const acceptedOrRejectedSubmitGeneration = (
    transaction: VenueTransaction,
    correlationId: string,
  ): SubmitGeneration | null =>
    selectSubmitGeneration(
      transaction,
      correlationId,
      new Set(['deduplicated', 'failed_before_acceptance']),
    );

  const evidenceForDigests = (
    transaction: VenueTransaction,
    correlationId: string,
    digests: readonly string[],
  ): readonly ProviderEvidence[] => {
    const selected = new Set(digests);
    return readEvidence(transaction, 'correlation_id = ?', [correlationId]).filter((item) =>
      selected.has(item.digest),
    );
  };

  const withinWindow = (recordedAt: string, now: Date): boolean =>
    now.getTime() - Date.parse(recordedAt) <= configuration.deduplicationWindowMilliseconds;

  const rejectionReason = (
    transaction: VenueTransaction,
    order: ExchangeOrderRequest,
  ): { readonly reason: SubmissionRejection } | { readonly instrument: Instrument } => {
    if (findAccount(order.accountId) === undefined) return { reason: 'unknown_account' };
    const instrument = findInstrument(order.instrumentId);
    if (instrument === undefined) return { reason: 'unknown_instrument' };
    if (marketPriceOutsideBound(order, instrument)) return { reason: 'price_bound_exceeded' };
    if (order.side === 'buy') {
      const cash = readBalance(transaction, 'cash', {
        accountId: order.accountId,
        asset: CONTROL_CURRENCY,
      });
      const required = addDecimal(
        multiplyDecimal(order.quantity, priceBound(order), 'ceiling'),
        maximumFeeExposure,
      );
      if (compareDecimal(cash, required) === -1) return { reason: 'insufficient_cash' };
    } else {
      const holding = readBalance(transaction, 'holding', {
        accountId: order.accountId,
        asset: instrument.baseAsset,
      });
      if (compareDecimal(holding, order.quantity) === -1) {
        return { reason: 'insufficient_holdings' };
      }
      const price = fillPrice(order, instrument);
      if (price !== null) {
        const cash = readBalance(transaction, 'cash', {
          accountId: order.accountId,
          asset: CONTROL_CURRENCY,
        });
        const available = addDecimal(cash, multiplyDecimal(order.quantity, price, 'floor'));
        if (compareDecimal(available, configuration.feePerFill) === -1) {
          return { reason: 'insufficient_cash' };
        }
      }
    }
    return { instrument };
  };

  const settleFill = (
    transaction: VenueTransaction,
    {
      party,
      quantity,
      price,
    }: { readonly party: FillParty; readonly quantity: Decimal; readonly price: Decimal },
  ): void => {
    const cashKey = { accountId: party.accountId, asset: CONTROL_CURRENCY };
    const holdingKey = { accountId: party.accountId, asset: party.baseAsset };
    const cash = readBalance(transaction, 'cash', cashKey);
    const holding = readBalance(transaction, 'holding', holdingKey);
    const fee = configuration.feePerFill;
    if (party.side === 'buy') {
      const cost = addDecimal(multiplyDecimal(quantity, price, 'ceiling'), fee);
      writeBalance(transaction, 'cash', { ...cashKey, value: subtractDecimal(cash, cost) });
      writeBalance(transaction, 'holding', {
        ...holdingKey,
        value: addDecimal(holding, quantity),
      });
      return;
    }
    const proceeds = multiplyDecimal(quantity, price, 'floor');
    writeBalance(transaction, 'holding', {
      ...holdingKey,
      value: subtractDecimal(holding, quantity),
    });
    writeBalance(transaction, 'cash', {
      ...cashKey,
      value: subtractDecimal(addDecimal(cash, proceeds), fee),
    });
  };

  const recordFill = (
    transaction: VenueTransaction,
    {
      orderRef,
      correlationId,
      party,
      quantity,
      price,
      observedAt,
    }: PlannedFill & {
      readonly orderRef: string;
      readonly correlationId: string;
      readonly party: FillParty;
      readonly observedAt: string;
    },
  ): ProviderEvidence => {
    const [row] = transaction.queryRows(
      'SELECT COUNT(*) AS count FROM venue_fills WHERE order_ref = ?',
      [orderRef],
    );
    const fillRef = `${orderRef}-f${countRow.parse(row).count + 1}`;
    const fill = emit(transaction, {
      correlationId,
      orderRef,
      kind: 'fill',
      payload: {
        orderRef,
        fillRef,
        quantity,
        price,
        fee: configuration.feePerFill,
        feeAsset: CONTROL_CURRENCY,
      },
      observedAt,
    });
    transaction.execute(
      `INSERT INTO venue_fills (fill_ref, order_ref, quantity, price, fee, fee_asset,
        source_sequence, filled_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        fillRef,
        orderRef,
        quantity,
        price,
        configuration.feePerFill,
        CONTROL_CURRENCY,
        fill.sourceSequence,
        observedAt,
      ],
    );
    settleFill(transaction, { party, quantity, price });
    return fill;
  };

  const partialCompletionsFor = (
    { quantity }: { readonly quantity: Decimal },
    target: FaultTarget,
  ) =>
    selectFaults('partial_completion', target).filter(
      ({ point }) => compareDecimal(sumQuantities(point.fills), quantity) === -1,
    );

  const acceptancePlan = (
    transaction: VenueTransaction,
    {
      order,
      instrument,
      target,
    }: {
      readonly order: ExchangeOrderRequest;
      readonly instrument: Instrument;
      readonly target: FaultTarget;
    },
  ): { readonly fills: readonly PlannedFill[]; readonly status: OrderStatus } => {
    const partial = claimFirstFault(transaction, partialCompletionsFor(order, target));
    if (partial !== null) return { fills: partial.fills, status: 'working' };
    const price = fillPrice(order, instrument);
    if (price !== null) return { fills: [{ quantity: order.quantity, price }], status: 'filled' };
    return {
      fills: [],
      status: order.timeInForce === 'good_til_cancelled' ? 'working' : 'cancelled',
    };
  };

  const acceptOrder = (
    transaction: VenueTransaction,
    {
      correlationId,
      order,
      instrument,
      observedAt,
    }: {
      readonly correlationId: string;
      readonly order: ExchangeOrderRequest;
      readonly instrument: Instrument;
      readonly observedAt: string;
    },
  ) => {
    const submissionOrdinal = store.nextSubmissionOrdinal(transaction);
    const orderRef = `v-${submissionOrdinal}`;
    const target = { instrumentId: order.instrumentId, submissionOrdinal };
    const { fills, status } = acceptancePlan(transaction, { order, instrument, target });
    const filledQuantity = sumQuantities(fills);
    transaction.execute(
      `INSERT INTO venue_orders (order_ref, submission_ordinal, correlation_id, account_id,
        instrument_id, side, order_type, quantity, limit_price, worst_price, time_in_force,
        status, filled_quantity, accepted_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        orderRef,
        submissionOrdinal,
        correlationId,
        order.accountId,
        order.instrumentId,
        order.side,
        order.orderType,
        order.quantity,
        order.limitPrice,
        order.worstPrice,
        order.timeInForce,
        status,
        filledQuantity,
        observedAt,
      ],
    );
    const party = { accountId: order.accountId, side: order.side, baseAsset: instrument.baseAsset };
    const evidence = [
      emit(transaction, {
        correlationId,
        orderRef,
        kind: 'submission_accepted',
        payload: { orderRef, correlationId },
        observedAt,
      }),
      ...fills.map((fill) =>
        recordFill(transaction, { ...fill, orderRef, correlationId, party, observedAt }),
      ),
      emit(transaction, {
        correlationId,
        orderRef,
        kind: 'order_status',
        payload: {
          orderRef,
          status,
          filledQuantity,
          remainingQuantity:
            status === 'working' ? subtractDecimal(order.quantity, filledQuantity) : zero,
        },
        observedAt,
      }),
    ];
    return { orderRef, target, status, evidence };
  };

  const submissionDelivery = (
    transaction: VenueTransaction,
    target: FaultTarget,
  ): SubmissionDelivery => {
    const response = claimFirstFault(
      transaction,
      selectFaults('lost_or_delayed_response', target),
      ({ occurrences }) => occurrences,
    );
    if (response === null) return returnedDelivery;
    return response.mode === 'lost'
      ? { kind: 'lost' }
      : { kind: 'delayed', delayMilliseconds: response.delayMilliseconds };
  };

  const submitOrder = (
    transaction: VenueTransaction,
    {
      correlationId,
      order,
      now,
    }: {
      readonly correlationId: string;
      readonly order: ExchangeOrderRequest;
      readonly now: Date;
    },
  ) => {
    const generation = latestSubmitGeneration(transaction, correlationId);
    const replayable =
      generation !== null &&
      generation.outcome.kind !== 'failed_before_acceptance' &&
      withinWindow(generation.recordedAt, now)
        ? generation.outcome
        : null;
    if (replayable !== null) {
      const evidence = evidenceForDigests(transaction, correlationId, replayable.evidenceDigests);
      return {
        evidence,
        orderRef: replayable.kind === 'accepted' ? replayable.orderRef : null,
        delivery: returnedDelivery,
        outcome: { kind: 'deduplicated', evidenceDigests: evidenceDigests(evidence) },
      };
    }
    const failure = claimFirstFault(
      transaction,
      selectFaults('failure_before_acceptance', {
        instrumentId: order.instrumentId,
        submissionOrdinal: store.upcomingSubmissionOrdinal(transaction),
      }),
      ({ occurrences }) => occurrences,
    );
    if (failure !== null) {
      return {
        evidence: [],
        orderRef: null,
        delivery: failedBeforeAcceptanceDelivery,
        outcome: { kind: 'failed_before_acceptance' },
      };
    }
    const observedAt = now.toISOString();
    const decision = rejectionReason(transaction, order);
    if ('reason' in decision) {
      const evidence = [
        emit(transaction, {
          correlationId,
          orderRef: null,
          kind: 'submission_rejected',
          payload: { correlationId, reason: decision.reason },
          observedAt,
        }),
      ];
      return {
        evidence,
        orderRef: null,
        delivery: returnedDelivery,
        outcome: {
          kind: 'rejected',
          reason: decision.reason,
          evidenceDigests: evidenceDigests(evidence),
        },
      };
    }
    const { orderRef, target, status, evidence } = acceptOrder(transaction, {
      correlationId,
      order,
      instrument: decision.instrument,
      observedAt,
    });
    return {
      evidence,
      orderRef,
      delivery: submissionDelivery(transaction, target),
      outcome: { kind: 'accepted', orderRef, status, evidenceDigests: evidenceDigests(evidence) },
    };
  };

  const confirmCancellation = (
    transaction: VenueTransaction,
    {
      correlationId,
      order,
      observedAt,
    }: { readonly correlationId: string; readonly order: VenueOrder; readonly observedAt: string },
  ) => {
    const cancelledQuantity = remainingQuantity(order);
    transaction.execute(
      "UPDATE venue_orders SET status = 'cancelled', filled_quantity = ? WHERE order_ref = ?",
      [order.filledQuantity, order.orderRef],
    );
    const evidence = [
      emit(transaction, {
        correlationId,
        orderRef: order.orderRef,
        kind: 'cancellation_confirmed',
        payload: { cancelledQuantity },
        observedAt,
      }),
      emit(transaction, {
        correlationId,
        orderRef: order.orderRef,
        kind: 'order_status',
        payload: {
          orderRef: order.orderRef,
          status: 'cancelled',
          filledQuantity: order.filledQuantity,
          remainingQuantity: zero,
        },
        observedAt,
      }),
    ];
    return { cancelledQuantity, evidence };
  };

  const confirmWithLateFill = (
    transaction: VenueTransaction,
    {
      correlationId,
      order,
      observedAt,
    }: { readonly correlationId: string; readonly order: VenueOrder; readonly observedAt: string },
  ) => {
    const lateFill = claimFirstFault(
      transaction,
      selectFaults('late_fill_after_cancellation', faultTargetOf(order)).filter(
        ({ point }) => compareDecimal(point.quantity, remainingQuantity(order)) === -1,
      ),
    );
    const lateEvidence =
      lateFill === null
        ? []
        : [
            recordFill(transaction, {
              orderRef: order.orderRef,
              correlationId: order.correlationId,
              party: orderParty(order),
              quantity: lateFill.quantity,
              price: lateFill.price,
              observedAt,
            }),
          ];
    const { cancelledQuantity, evidence } = confirmCancellation(transaction, {
      correlationId,
      order:
        lateFill === null
          ? order
          : { ...order, filledQuantity: addDecimal(order.filledQuantity, lateFill.quantity) },
      observedAt,
    });
    return { cancelledQuantity, evidence: [...lateEvidence, ...evidence] };
  };

  const replayCancellation = (
    transaction: VenueTransaction,
    {
      correlationId,
      orderRef,
      unloggedDigests = [],
    }: {
      readonly correlationId: string;
      readonly orderRef: string | null;
      readonly unloggedDigests?: readonly string[];
    },
  ): readonly ProviderEvidence[] => {
    const cancellationEvidence = readEvidence(transaction, 'correlation_id = ?', [correlationId]);
    if (orderRef === null) return cancellationEvidence;
    const delivered = new Set<string>(unloggedDigests);
    const [first] = transaction.queryRows(
      `SELECT outcome_json AS outcome FROM venue_requests
        WHERE kind = 'cancel' AND correlation_id = ? ORDER BY sequence LIMIT 1`,
      [correlationId],
    );
    if (first !== undefined) {
      const firstOutcome = cancellationOutcome.parse(storedOutcomeRow.parse(first).outcome);
      for (const digest of firstOutcome.evidenceDigests) delivered.add(digest);
    }
    const lookups = transaction.queryRows(
      `SELECT outcome_json AS outcome FROM venue_requests
        WHERE kind = 'lookup' AND correlation_id = ?
          AND json_extract(outcome_json, '$.kind') = 'found'`,
      [correlationId],
    );
    for (const row of lookups) {
      const found = cancellationOutcome.parse(storedOutcomeRow.parse(row).outcome);
      for (const digest of found.evidenceDigests) delivered.add(digest);
    }
    const lateFills = readEvidence(transaction, 'order_ref = ? AND correlation_id <> ?', [
      orderRef,
      correlationId,
    ]).filter(({ digest }) => delivered.has(digest));
    return [...lateFills, ...cancellationEvidence];
  };

  const cancelOrder = (
    transaction: VenueTransaction,
    {
      correlationId,
      orderCorrelationId,
      now,
    }: { readonly correlationId: string; readonly orderCorrelationId: string; readonly now: Date },
  ) => {
    const [existing] = transaction.queryRows(
      'SELECT order_ref AS orderRef, status FROM venue_cancellations WHERE correlation_id = ?',
      [correlationId],
    );
    if (existing !== undefined) {
      const { orderRef } = cancellationRow.parse(existing);
      const evidence = replayCancellation(transaction, { correlationId, orderRef });
      return {
        evidence,
        orderRef,
        outcome: { kind: 'deduplicated', evidenceDigests: evidenceDigests(evidence) },
      };
    }
    const observedAt = now.toISOString();
    const [row] = transaction.queryRows(
      `SELECT ${venueOrderColumns} FROM venue_orders WHERE correlation_id = ?
        ORDER BY submission_ordinal DESC LIMIT 1`,
      [orderCorrelationId],
    );
    const recordCancellation = (entry: {
      readonly orderRef: string | null;
      readonly status: CancellationStatus;
      readonly cancelledQuantity: Decimal | null;
    }) => {
      transaction.execute(
        `INSERT INTO venue_cancellations (correlation_id, order_ref, status, cancelled_quantity,
          requested_at, resolved_at) VALUES (?, ?, ?, ?, ?, ?)`,
        [
          correlationId,
          entry.orderRef,
          entry.status,
          entry.cancelledQuantity,
          observedAt,
          entry.status === 'pending' ? null : observedAt,
        ],
      );
    };
    if (row === undefined) {
      recordCancellation({ orderRef: null, status: 'rejected', cancelledQuantity: null });
      const evidence = [
        emit(transaction, {
          correlationId,
          orderRef: null,
          kind: 'cancellation_rejected',
          payload: { reason: 'unknown_order' },
          observedAt,
        }),
      ];
      return {
        evidence,
        orderRef: null,
        outcome: { kind: 'rejected', evidenceDigests: evidenceDigests(evidence) },
      };
    }
    const order = venueOrderRow.parse(row);
    const { orderRef } = order;
    if (terminalOrderStatuses.has(order.status)) {
      recordCancellation({ orderRef, status: 'irreversible', cancelledQuantity: null });
      const evidence = [
        emit(transaction, {
          correlationId,
          orderRef,
          kind: 'cancellation_irreversible',
          payload: {},
          observedAt,
        }),
      ];
      return {
        evidence,
        orderRef,
        outcome: { kind: 'irreversible', evidenceDigests: evidenceDigests(evidence) },
      };
    }
    const target = faultTargetOf(order);
    if (claimFirstFault(transaction, selectFaults('cancellation_rejected', target)) !== null) {
      recordCancellation({ orderRef, status: 'rejected', cancelledQuantity: null });
      const evidence = [
        emit(transaction, {
          correlationId,
          orderRef,
          kind: 'cancellation_rejected',
          payload: { reason: 'venue_rejected' },
          observedAt,
        }),
      ];
      return {
        evidence,
        orderRef,
        outcome: { kind: 'rejected', evidenceDigests: evidenceDigests(evidence) },
      };
    }
    const earlierCancellations = transaction
      .queryRows(
        'SELECT order_ref AS orderRef, status FROM venue_cancellations WHERE order_ref = ?',
        [orderRef],
      )
      .map((row) => cancellationRow.parse(row));
    if (earlierCancellations.some(({ status }) => status === 'pending')) {
      recordCancellation({ orderRef, status: 'rejected', cancelledQuantity: null });
      const evidence = [
        emit(transaction, {
          correlationId,
          orderRef,
          kind: 'cancellation_rejected',
          payload: { reason: 'cancellation_already_pending' },
          observedAt,
        }),
      ];
      return {
        evidence,
        orderRef,
        outcome: { kind: 'rejected', evidenceDigests: evidenceDigests(evidence) },
      };
    }
    if (
      earlierCancellations.length === 0 &&
      claimFirstFault(transaction, selectFaults('cancellation_pending_then_confirmed', target)) !==
        null
    ) {
      recordCancellation({ orderRef, status: 'pending', cancelledQuantity: null });
      const evidence = [
        emit(transaction, {
          correlationId,
          orderRef,
          kind: 'cancellation_pending',
          payload: {},
          observedAt,
        }),
      ];
      return {
        evidence,
        orderRef,
        outcome: { kind: 'pending', evidenceDigests: evidenceDigests(evidence) },
      };
    }
    const { cancelledQuantity, evidence } = confirmWithLateFill(transaction, {
      correlationId,
      order,
      observedAt,
    });
    recordCancellation({ orderRef, status: 'confirmed', cancelledQuantity });
    return {
      evidence,
      orderRef,
      outcome: { kind: 'confirmed', evidenceDigests: evidenceDigests(evidence) },
    };
  };

  const confirmPendingCancellation = (
    transaction: VenueTransaction,
    {
      correlationId,
      orderRef,
      now,
    }: { readonly correlationId: string; readonly orderRef: string; readonly now: Date },
  ): readonly ProviderEvidence[] => {
    const order = readOrder(transaction, orderRef);
    if (order === undefined || terminalOrderStatuses.has(order.status)) return [];
    const [selected] = selectFaults('cancellation_pending_then_confirmed', faultTargetOf(order));
    if (selected === undefined) return [];
    const [requested] = transaction.queryRows(
      `SELECT MIN(sequence) AS sequence FROM venue_requests
        WHERE kind = 'cancel' AND correlation_id = ?`,
      [correlationId],
    );
    const lookupNumber =
      answeredLookups(transaction, {
        correlationId,
        afterSequence: sequenceRow.parse(requested).sequence,
      }) + 1;
    if (lookupNumber !== selected.point.confirmAfterLookups) return [];
    claimFirstFault(transaction, [selected]);
    const observedAt = now.toISOString();
    const { cancelledQuantity, evidence } = confirmWithLateFill(transaction, {
      correlationId,
      order,
      observedAt,
    });
    transaction.execute(
      `UPDATE venue_cancellations SET status = 'confirmed', cancelled_quantity = ?,
        resolved_at = ? WHERE correlation_id = ?`,
      [cancelledQuantity, observedAt, correlationId],
    );
    return evidence;
  };

  const completeOnLookup = (
    transaction: VenueTransaction,
    {
      order,
      lookupNumber,
      now,
    }: { readonly order: VenueOrder; readonly lookupNumber: number; readonly now: Date },
  ): void => {
    if (terminalOrderStatuses.has(order.status)) return;
    const [selected] = partialCompletionsFor(order, faultTargetOf(order));
    if (selected === undefined) return;
    const { completion } = selected.point;
    if (completion.kind !== 'on_lookup' || completion.lookupCount !== lookupNumber) return;
    const pendingCancellation = transaction
      .queryRows(
        'SELECT order_ref AS orderRef, status FROM venue_cancellations WHERE order_ref = ?',
        [order.orderRef],
      )
      .some((row) => cancellationRow.parse(row).status === 'pending');
    if (pendingCancellation) return;
    claimFirstFault(transaction, [selected]);
    const observedAt = now.toISOString();
    recordFill(transaction, {
      orderRef: order.orderRef,
      correlationId: order.correlationId,
      party: orderParty(order),
      quantity: remainingQuantity(order),
      price: completion.price,
      observedAt,
    });
    transaction.execute(
      "UPDATE venue_orders SET status = 'filled', filled_quantity = ? WHERE order_ref = ?",
      [order.quantity, order.orderRef],
    );
    emit(transaction, {
      correlationId: order.correlationId,
      orderRef: order.orderRef,
      kind: 'order_status',
      payload: {
        orderRef: order.orderRef,
        status: 'filled',
        filledQuantity: order.quantity,
        remainingQuantity: zero,
      },
      observedAt,
    });
  };

  const contradictOnFirstLookup = (
    transaction: VenueTransaction,
    { order, now }: { readonly order: VenueOrder; readonly now: Date },
  ): void => {
    const target = faultTargetOf(order);
    if (claimFirstFault(transaction, selectFaults('contradictory_observations', target)) === null) {
      return;
    }
    const observedAt = now.toISOString();
    const sourceSequence = store.nextSourceSequence(transaction);
    const statuses = [
      {
        status: 'working',
        filledQuantity: order.filledQuantity,
        remaining: remainingQuantity(order),
      },
      { status: 'filled', filledQuantity: order.quantity, remaining: zero },
    ] as const;
    for (const { status, filledQuantity, remaining } of statuses) {
      emit(
        transaction,
        {
          correlationId: order.correlationId,
          orderRef: order.orderRef,
          kind: 'order_status',
          payload: {
            orderRef: order.orderRef,
            status,
            filledQuantity,
            remainingQuantity: remaining,
          },
          observedAt,
        },
        sourceSequence,
      );
    }
  };

  const claimReconciliationUnavailable = (
    transaction: VenueTransaction,
    order: VenueOrder,
  ): boolean =>
    claimFirstFault(
      transaction,
      selectFaults('reconciliation_unavailable', faultTargetOf(order)),
      ({ occurrences }) => occurrences,
    ) !== null;

  const lookupSubmission = (
    transaction: VenueTransaction,
    {
      correlationId,
      generation,
      now,
    }: {
      readonly correlationId: string;
      readonly generation: SubmitGeneration;
      readonly now: Date;
    },
  ): { readonly result: ExchangeLookupResult; readonly orderRef: string | null } | null => {
    const { outcome } = generation;
    if (outcome.kind !== 'accepted') return null;
    const order = readOrder(transaction, outcome.orderRef);
    if (order === undefined) return null;
    if (claimReconciliationUnavailable(transaction, order)) {
      return { result: { kind: 'unavailable' }, orderRef: null };
    }
    const lookupNumber =
      answeredLookups(transaction, { correlationId, afterSequence: generation.sequence }) + 1;
    completeOnLookup(transaction, { order, lookupNumber, now });
    const current = readOrder(transaction, order.orderRef) ?? order;
    if (lookupNumber === 1) contradictOnFirstLookup(transaction, { order: current, now });
    const evidence = readEvidence(transaction, 'order_ref = ?', [order.orderRef]);
    return evidence.length > 0
      ? { result: { kind: 'found', evidence }, orderRef: order.orderRef }
      : null;
  };

  const lookupCorrelation = (
    transaction: VenueTransaction,
    { correlationId, now }: { readonly correlationId: string; readonly now: Date },
  ): { readonly result: ExchangeLookupResult; readonly orderRef: string | null } => {
    if (cancellationCorrelationPattern.test(correlationId)) {
      const [row] = transaction.queryRows(
        'SELECT order_ref AS orderRef, status FROM venue_cancellations WHERE correlation_id = ?',
        [correlationId],
      );
      const cancellation = row === undefined ? null : cancellationRow.parse(row);
      if (cancellation !== null && cancellation.orderRef !== null) {
        const order = readOrder(transaction, cancellation.orderRef);
        if (order !== undefined && claimReconciliationUnavailable(transaction, order)) {
          return { result: { kind: 'unavailable' }, orderRef: null };
        }
      }
      const added =
        cancellation?.status === 'pending' && cancellation.orderRef !== null
          ? confirmPendingCancellation(transaction, {
              correlationId,
              orderRef: cancellation.orderRef,
              now,
            })
          : [];
      const evidence = replayCancellation(transaction, {
        correlationId,
        orderRef: cancellation?.orderRef ?? null,
        unloggedDigests: evidenceDigests(added),
      });
      return evidence.length > 0
        ? { result: { kind: 'found', evidence }, orderRef: cancellation?.orderRef ?? null }
        : { result: { kind: 'not_found', acceptanceClosed: false }, orderRef: null };
    }
    const generation = acceptedOrRejectedSubmitGeneration(transaction, correlationId);
    const submission =
      generation === null
        ? null
        : lookupSubmission(transaction, { correlationId, generation, now });
    if (submission !== null) return submission;
    if (generation?.outcome.kind === 'rejected') {
      const evidence = evidenceForDigests(
        transaction,
        correlationId,
        generation.outcome.evidenceDigests,
      );
      if (evidence.length > 0) return { result: { kind: 'found', evidence }, orderRef: null };
    }
    return { result: { kind: 'not_found', acceptanceClosed: false }, orderRef: null };
  };

  const quoteInstrument = (
    transaction: VenueTransaction,
    {
      accountId,
      instrumentId,
      now,
    }: {
      readonly accountId: string;
      readonly instrumentId: string;
      readonly now: Date;
    },
  ): ExchangeQuote | null => {
    const instrument = findInstrument(instrumentId);
    if (findAccount(accountId) === undefined || instrument === undefined) return null;
    return ExchangeQuoteSchema.parse({
      instrumentId,
      bid: instrument.bid,
      ask: instrument.ask,
      observedAt: now.toISOString(),
      sourceSequence: store.nextSourceSequence(transaction),
    });
  };

  const observeAccounts = (
    transaction: VenueTransaction,
    { sourceSequence, now }: { readonly sourceSequence: number; readonly now: Date },
  ): ObservationBatch => {
    const provenance = { bindingId, sourceSequence, observedAt: now.toISOString() };
    const fact = { executionPosture, provenance };
    return ObservationBatchSchema.parse({
      accounts: configuration.accounts.map(({ accountId }) => ({ accountId, ...fact })),
      instruments: configuration.instruments.map((instrument) => ({
        instrumentId: exchangeInstrumentId(instrument),
        baseAsset: instrument.baseAsset,
        quoteAsset: instrument.quoteAsset,
        ...fact,
      })),
      cash: readBalances(transaction, 'cash').map(({ accountId, asset, value }) => ({
        accountId,
        asset,
        amount: value,
        ...fact,
      })),
      holdings: readBalances(transaction, 'holding').map(({ accountId, asset, value }) => ({
        accountId,
        instrumentId: `${asset}-${CONTROL_CURRENCY}`,
        quantity: value,
        ...fact,
      })),
    });
  };

  return {
    bindingId,
    revision: configuration.bindingRevision,
    capabilityFacts,
    capabilityDigest: exchangeCapabilityDigest(capabilityFacts),
    executionPosture,
    quote: (access, request) => {
      requireBinding(access);
      return inTransaction((transaction, now) => {
        const quote = quoteInstrument(transaction, { ...request, now });
        store.logRequest(transaction, {
          kind: 'quote',
          correlationId: null,
          request,
          outcome:
            quote === null
              ? { kind: 'not_quoted' }
              : { kind: 'quoted', sourceSequence: quote.sourceSequence },
        });
        return quote === null
          ? ({ kind: 'unavailable' } as const)
          : ({ kind: 'quote', quote } as const);
      });
    },
    observe: (access) => {
      requireBinding(access);
      return inTransaction((transaction, now) => {
        const sourceSequence = store.nextSourceSequence(transaction);
        const batch = observeAccounts(transaction, { sourceSequence, now });
        store.logRequest(transaction, {
          kind: 'observe',
          correlationId: null,
          request: {},
          outcome: {
            kind: 'observed',
            sourceSequence,
            accounts: batch.accounts.length,
            instruments: batch.instruments.length,
            cash: batch.cash.length,
            holdings: batch.holdings.length,
          },
        });
        return duplicatedObservations(transaction, batch);
      });
    },
    submit: (access, order) => {
      requireBinding(access);
      return Effect.flatMap(
        inTransaction((transaction, now) => {
          const { evidence, orderRef, delivery, outcome } = submitOrder(transaction, {
            correlationId: access.correlationId,
            order,
            now,
          });
          store.logRequest(transaction, {
            kind: 'submit',
            correlationId: access.correlationId,
            request: { actionId: access.actionId, order },
            outcome,
          });
          return { evidence: duplicatedForOrder(transaction, orderRef, evidence), delivery };
        }),
        deliverSubmission,
      );
    },
    lookup: (access, correlationId) => {
      requireBinding(access);
      return inTransaction((transaction, now): ExchangeLookupResult => {
        const { result, orderRef } = lookupCorrelation(transaction, { correlationId, now });
        store.logRequest(transaction, {
          kind: 'lookup',
          correlationId,
          request: { correlationId },
          outcome:
            result.kind === 'found'
              ? { kind: 'found', evidenceDigests: evidenceDigests(result.evidence) }
              : result,
        });
        return result.kind === 'found'
          ? { kind: 'found', evidence: duplicatedForOrder(transaction, orderRef, result.evidence) }
          : result;
      });
    },
    cancel: (access, request) => {
      requireBinding(access);
      return inTransaction((transaction, now) => {
        const { evidence, orderRef, outcome } = cancelOrder(transaction, {
          correlationId: access.correlationId,
          orderCorrelationId: request.orderCorrelationId,
          now,
        });
        store.logRequest(transaction, {
          kind: 'cancel',
          correlationId: access.correlationId,
          request: { actionId: access.actionId, orderCorrelationId: request.orderCorrelationId },
          outcome,
        });
        return duplicatedForOrder(transaction, orderRef, evidence);
      });
    },
  };
};

export const openVerificationVenue = ({
  stateDirectory,
  configuration,
  clock,
}: {
  readonly stateDirectory: string;
  readonly configuration: unknown;
  readonly clock: () => Date;
}): Effect.Effect<VerificationVenue, VenueConfigurationInvalid | VenueStoreError> =>
  Effect.map(openVenueStore({ stateDirectory, configuration, clock }), (store) => ({
    binding: makeBinding(store, clock),
    close: store.close,
  }));
