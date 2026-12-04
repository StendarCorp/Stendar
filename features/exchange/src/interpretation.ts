import { createHash } from 'node:crypto';
import {
  CONTROL_CURRENCY,
  addDecimal,
  canonicalJsonStringify,
  compareDecimal,
  decimalToScaled,
  parseDecimal,
  scaledToDecimal,
  subtractDecimal,
  valueInControlCurrency,
  type Decimal,
  compareEvidenceSource,
  compareObservationInstants,
  compareObservationTexts,
} from '@stendar/control/contracts';
import {
  providerEvidenceFactDigest,
  type OutcomeCancellation,
  type OutcomeExposure,
  type OutcomeInterpretation,
  type OutcomeStatus,
  type ProviderEvidence,
  type StoredPlan,
} from '@stendar/control/actions';
import {
  acquisitionId,
  feeId,
  fillId,
  orderId,
  type AcquisitionId,
  type ExchangeConsequences,
  type FeeId,
  type FillId,
  type OrderId,
} from '@stendar/control/books';
import {
  parseExchangeEvidence,
  type ExchangeCapabilityFacts,
  type ExchangeEvidence,
} from './binding.js';
import type { ExchangeEnvelopeV2 } from './envelope-v2.js';
import { exchangeInstrumentId, exchangePriceBound } from './envelope.js';

const booksIdentifier = (prefix: string, source: string): string =>
  `${prefix}_${createHash('sha256').update(source, 'utf8').digest('hex').slice(0, 32)}`;

export const exchangeBooksOrderId = ({
  bindingId,
  orderRef,
}: {
  readonly bindingId: string;
  readonly orderRef: string;
}): OrderId => orderId(booksIdentifier('ord', `order:${bindingId}:${orderRef}`));

export const exchangeBooksFillId = ({
  bindingId,
  fillRef,
}: {
  readonly bindingId: string;
  readonly fillRef: string;
}): FillId => fillId(booksIdentifier('fil', `fill:${bindingId}:${fillRef}`));

export const exchangeBooksFeeId = (fill: FillId): FeeId =>
  feeId(booksIdentifier('fee', `fee:${fill}`));

export const exchangeBooksAcquisitionId = (order: OrderId): AcquisitionId =>
  acquisitionId(booksIdentifier('acq', `acquisition:${order}`));

type EvidenceKind = ExchangeEvidence['kind'];
type EvidenceOf<Kind extends EvidenceKind> = Extract<ExchangeEvidence, { readonly kind: Kind }>;
type FillEvidence = EvidenceOf<'fill'>;
type CancellationEvidence = EvidenceOf<
  | 'cancellation_rejected'
  | 'cancellation_pending'
  | 'cancellation_confirmed'
  | 'cancellation_irreversible'
>;
type VenueOrderStatus = EvidenceOf<'order_status'>['payload']['status'];

type Latest<Value> =
  | { readonly kind: 'none' }
  | { readonly kind: 'agreed'; readonly value: Value }
  | { readonly kind: 'contested' };

interface CountedFill {
  readonly payload: FillEvidence['payload'];
  readonly first: FillEvidence;
}

type InterpretationFacts = Pick<ExchangeCapabilityFacts, 'ordering' | 'maximumFillsPerOrder'>;

type Comparison = -1 | 0 | 1;

interface EvidenceOrder {
  readonly rank: (left: ExchangeEvidence, right: ExchangeEvidence) => Comparison;
  readonly statusRank: (
    left: EvidenceOf<'order_status'>,
    right: EvidenceOf<'order_status'>,
  ) => Comparison;
  readonly position: (left: ExchangeEvidence, right: ExchangeEvidence) => Comparison;
  readonly recency: (left: ExchangeEvidence, right: ExchangeEvidence) => Comparison;
  readonly provenanceSequence: (item: ExchangeEvidence) => ExchangeEvidence['sourceSequence'];
}

const zero = parseDecimal('0');
const unitScale = decimalToScaled(parseDecimal('1'));
const terminalVenueStatuses: ReadonlySet<VenueOrderStatus> = new Set([
  'filled',
  'partially_filled_terminal',
  'cancelled',
]);

const cancellationOutcomes = {
  cancellation_rejected: 'rejected',
  cancellation_pending: 'pending',
  cancellation_confirmed: 'confirmed',
  cancellation_irreversible: 'irreversible',
} as const satisfies Record<CancellationEvidence['kind'], OutcomeCancellation>;

const isCancellation = (item: ExchangeEvidence): item is CancellationEvidence =>
  item.kind in cancellationOutcomes;

const ofKind = <Kind extends EvidenceKind>(
  evidence: readonly ExchangeEvidence[],
  kind: Kind,
): readonly EvidenceOf<Kind>[] =>
  evidence.filter((item): item is EvidenceOf<Kind> => item.kind === kind);

const sequenceRank = (item: ExchangeEvidence): number => item.sourceSequence ?? -1;

const compareValues = <Value extends number | string>(left: Value, right: Value): Comparison => {
  if (left === right) return 0;
  return left > right ? 1 : -1;
};

const compareSequence = (left: ExchangeEvidence, right: ExchangeEvidence): Comparison =>
  compareValues(sequenceRank(left), sequenceRank(right));

const finished = (item: ExchangeEvidence): boolean =>
  item.kind === 'order_status' && terminalVenueStatuses.has(interpretedStatus(item));

const compareFactDigest = (left: ExchangeEvidence, right: ExchangeEvidence): Comparison =>
  compareValues(providerEvidenceFactDigest(left), providerEvidenceFactDigest(right));

const compareProviderTimestamp = (left: ExchangeEvidence, right: ExchangeEvidence): Comparison =>
  compareObservationInstants(left.observedAt, right.observedAt) || compareFactDigest(left, right);

const compareProviderTimestampStatus = (
  left: EvidenceOf<'order_status'>,
  right: EvidenceOf<'order_status'>,
): Comparison =>
  compareObservationInstants(left.observedAt, right.observedAt) ||
  compareValues(Number(finished(left)), Number(finished(right))) ||
  (finished(left) && finished(right) ? 0 : compareFactDigest(left, right));

const evidenceOrder = (ordering: ExchangeCapabilityFacts['ordering']): EvidenceOrder => {
  switch (ordering) {
    case 'source_sequence':
      return {
        rank: compareSequence,
        statusRank: compareSequence,
        position: compareSequence,
        recency: compareEvidenceSource,
        provenanceSequence: (item) => item.sourceSequence,
      };
    case 'provider_timestamp':
      return {
        rank: compareProviderTimestamp,
        statusRank: compareProviderTimestampStatus,
        position: (left, right) => compareObservationInstants(left.observedAt, right.observedAt),
        recency: compareProviderTimestamp,
        provenanceSequence: () => null,
      };
    default: {
      const unexpected: never = ordering;
      return unexpected;
    }
  }
};

const distinct = <Value>(values: readonly Value[]): readonly Value[] => [...new Set(values)];

const topRanked = <Item extends ExchangeEvidence>(
  items: readonly Item[],
  compare: (left: Item, right: Item) => Comparison,
): readonly Item[] => {
  const [first, ...rest] = items;
  if (first === undefined) return [];
  const top = rest.reduce((best, item) => (compare(item, best) === 1 ? item : best), first);
  return items.filter((item) => compare(item, top) === 0);
};

const latestValue = <Item extends ExchangeEvidence, Value>(
  items: readonly Item[],
  valueOf: (item: Item) => Value,
  compare: (left: Item, right: Item) => Comparison,
): Latest<Value> => {
  const values = distinct(topRanked(items, compare).map(valueOf));
  const [only, ...others] = values;
  if (only === undefined) return { kind: 'none' };
  return others.length === 0 ? { kind: 'agreed', value: only } : { kind: 'contested' };
};

const laterItem =
  (order: EvidenceOrder) =>
  (left: ExchangeEvidence, right: ExchangeEvidence): ExchangeEvidence =>
    (order.recency(left, right) || compareObservationTexts(left.observedAt, right.observedAt)) >= 0
      ? left
      : right;

const interpretedStatus = (item: EvidenceOf<'order_status'>): VenueOrderStatus =>
  item.payload.status === 'cancelled' && compareDecimal(item.payload.filledQuantity, zero) === 1
    ? 'partially_filled_terminal'
    : item.payload.status;

const terminalStatusWithoutCountedFills = (
  latestStatus: Latest<VenueOrderStatus>,
  filled: Decimal,
): boolean =>
  latestStatus.kind === 'agreed' &&
  (latestStatus.value === 'filled' || latestStatus.value === 'partially_filled_terminal') &&
  compareDecimal(filled, zero) === 0;

const finishedStatusReopened = (
  latestStatus: Latest<VenueOrderStatus>,
  statuses: readonly EvidenceOf<'order_status'>[],
): boolean =>
  latestStatus.kind === 'agreed' &&
  !terminalVenueStatuses.has(latestStatus.value) &&
  statuses.some(finished);

const positionPrefixes = (
  evidence: readonly ExchangeEvidence[],
  order: EvidenceOrder,
): readonly (readonly ExchangeEvidence[])[] => {
  const prefixes = new Map(
    evidence.map((boundary) => {
      const prefix = evidence.filter((item) => order.position(item, boundary) <= 0);
      return [prefix.length, prefix] as const;
    }),
  );
  return [...prefixes.entries()]
    .sort(([left], [right]) => left - right)
    .map(([, prefix]) => prefix);
};

const booksStateKey = (books: ExchangeConsequences): string =>
  canonicalJsonStringify([books.order.status, books.fills.map(({ id }) => id).sort()]);

const booksChangeAfterClosing = (states: readonly (ExchangeConsequences | null)[]): boolean => {
  const applied = states.filter((books): books is ExchangeConsequences => books !== null);
  const closing = applied.findIndex((books) => books.order.status !== 'working');
  const closed = applied[closing];
  return (
    closed !== undefined &&
    applied.slice(closing + 1).some((books) => booksStateKey(books) !== booksStateKey(closed))
  );
};

const rejectionDisputed = ({
  rejected,
  accepted,
  latestStatus,
}: {
  readonly rejected: boolean;
  readonly accepted: boolean;
  readonly latestStatus: Latest<VenueOrderStatus>;
}): boolean => rejected && (accepted || latestStatus.kind !== 'none');

const filledStatusCountMismatch = (
  latestStatus: Latest<VenueOrderStatus>,
  filled: Decimal,
  quantity: Decimal,
): boolean =>
  latestStatus.kind === 'agreed' &&
  latestStatus.value === 'filled' &&
  compareDecimal(filled, quantity) !== 0;

const terminalStatusDisagreesWithCountedFills = ({
  latestStatus,
  latestFilledQuantity,
  statuses,
  filled,
}: {
  readonly latestStatus: Latest<VenueOrderStatus>;
  readonly latestFilledQuantity: Latest<Decimal>;
  readonly statuses: readonly EvidenceOf<'order_status'>[];
  readonly filled: Decimal;
}): boolean =>
  latestStatus.kind === 'agreed' &&
  terminalVenueStatuses.has(latestStatus.value) &&
  (latestFilledQuantity.kind !== 'agreed' ||
    compareDecimal(latestFilledQuantity.value, filled) !== 0 ||
    statuses.some((item) => compareDecimal(item.payload.filledQuantity, filled) === 1));

const fullFillDisagreesWithTerminalStatus = (
  latestStatus: Latest<VenueOrderStatus>,
  filled: Decimal,
  quantity: Decimal,
): boolean =>
  latestStatus.kind === 'agreed' &&
  compareDecimal(filled, quantity) === 0 &&
  (latestStatus.value === 'cancelled' || latestStatus.value === 'partially_filled_terminal');

const lookupNotFoundTiesTopRank = (
  evidence: readonly ExchangeEvidence[],
  order: EvidenceOrder,
): boolean => topRanked(evidence, order.rank).some((item) => item.kind === 'lookup_not_found');

const uncertaintyNotSuperseded = (
  uncertainties: readonly EvidenceOf<'uncertain'>[],
  orderFacts: readonly ExchangeEvidence[],
  order: EvidenceOrder,
): boolean =>
  uncertainties.some((uncertainty) =>
    orderFacts.every((item) => order.position(uncertainty, item) >= 0),
  );

const postureDisputed = (evidence: readonly ExchangeEvidence[], order: EvidenceOrder): boolean => {
  const [first, ...rest] = evidence;
  if (first === undefined) return false;
  const latest = rest.reduce(laterItem(order), first);
  return (
    distinct(
      evidence
        .filter((item) => order.recency(item, latest) === 0)
        .map((item) => item.executionPosture),
    ).length > 1
  );
};

const feeAssetAccepted = (envelope: ExchangeEnvelopeV2, asset: string): boolean => {
  if (envelope.feeRate === null) {
    return asset === CONTROL_CURRENCY;
  }
  return (
    asset === envelope.feeAsset &&
    valueInControlCurrency({ asset, amount: zero, basis: envelope.valuation.fee }) !== null
  );
};

const countFills = ({
  fills,
  envelope,
  facts,
  order,
}: {
  readonly fills: readonly FillEvidence[];
  readonly envelope: ExchangeEnvelopeV2;
  readonly facts: InterpretationFacts;
  readonly order: EvidenceOrder;
}): { readonly counted: readonly CountedFill[]; readonly contradicted: boolean } => {
  const byRef = new Map<string, FillEvidence[]>();
  for (const fill of fills) {
    byRef.set(fill.payload.fillRef, [...(byRef.get(fill.payload.fillRef) ?? []), fill]);
  }
  const counted: CountedFill[] = [];
  let contradicted = byRef.size > facts.maximumFillsPerOrder;
  for (const items of byRef.values()) {
    const [first, ...rest] = items;
    if (first === undefined) continue;
    const payloads = distinct(items.map((item) => canonicalJsonStringify(item.payload)));
    if (payloads.length !== 1 || !feeAssetAccepted(envelope, first.payload.feeAsset)) {
      contradicted = true;
      continue;
    }
    counted.push({
      payload: first.payload,
      first: rest.reduce(
        (earliest, item) => (order.rank(item, earliest) === -1 ? item : earliest),
        first,
      ),
    });
  }
  counted.sort(
    (left, right) =>
      order.rank(left.first, right.first) ||
      compareValues(left.payload.fillRef, right.payload.fillRef),
  );
  return { counted, contradicted };
};

const sumDecimals = (values: readonly Decimal[]): Decimal => values.reduce(addDecimal, zero);

const fillNotional = (fills: readonly CountedFill[]): Decimal => {
  const exact = fills.reduce(
    (total, { payload }) =>
      total + decimalToScaled(payload.quantity) * decimalToScaled(payload.price),
    0n,
  );
  return scaledToDecimal((exact + unitScale - 1n) / unitScale);
};

const outcomeStatus = ({
  contradicted,
  rejected,
  accepted,
  latestStatus,
  filled,
  quantity,
}: {
  readonly contradicted: boolean;
  readonly rejected: boolean;
  readonly accepted: boolean;
  readonly latestStatus: Latest<VenueOrderStatus>;
  readonly filled: Decimal;
  readonly quantity: Decimal;
}): OutcomeStatus => {
  const nothingFilled = compareDecimal(filled, zero) === 0;
  if (contradicted) return 'uncertain';
  if (rejected && nothingFilled) return 'failed_before_acceptance';
  if (latestStatus.kind === 'agreed' && terminalVenueStatuses.has(latestStatus.value)) {
    if (compareDecimal(filled, quantity) === 0) return 'succeeded';
    if (!nothingFilled) return 'partially_succeeded';
    if (latestStatus.value === 'cancelled') return 'cancelled_before_fill';
  }
  if (accepted) return 'working';
  return 'uncertain';
};

const outcomeExposure = (
  status: OutcomeStatus,
  fills: readonly CountedFill[],
  fees: Decimal,
): OutcomeExposure => {
  switch (status) {
    case 'working':
    case 'uncertain':
      return { kind: 'open' };
    case 'failed_before_acceptance':
    case 'cancelled_before_fill':
      return { kind: 'resolved', actualNotional: zero, actualCount: 0 };
    case 'succeeded':
    case 'partially_succeeded':
      return {
        kind: 'resolved',
        actualNotional: addDecimal(fillNotional(fills), fees),
        actualCount: 1,
      };
    default: {
      const unexpected: never = status;
      return unexpected;
    }
  }
};

const objectiveMet = (
  status: OutcomeStatus,
  completion: ExchangeEnvelopeV2['completion'],
  filled: Decimal,
): boolean | null => {
  if (status === 'working' || status === 'uncertain') return null;
  switch (completion.kind) {
    case 'exact':
      return compareDecimal(filled, completion.quantity) === 0;
    case 'minimum':
      return compareDecimal(filled, completion.minimumQuantity) >= 0;
    default: {
      const unexpected: never = completion;
      return unexpected;
    }
  }
};

const booksOrderStatus = ({
  rejected,
  latestStatus,
  filled,
}: {
  readonly rejected: boolean;
  readonly latestStatus: Latest<VenueOrderStatus>;
  readonly filled: Decimal;
}): ExchangeConsequences['order']['status'] => {
  const nothingFilled = compareDecimal(filled, zero) === 0;
  if (rejected && nothingFilled) return 'rejected';
  if (latestStatus.kind !== 'agreed') return 'working';
  if (latestStatus.value === 'cancelled') {
    return nothingFilled ? 'cancelled' : 'partially_filled_terminal';
  }
  return latestStatus.value;
};

const booksOrder = ({
  envelope,
  id,
  status,
  cancellationPending,
}: {
  readonly envelope: ExchangeEnvelopeV2;
  readonly id: OrderId;
  readonly status: ExchangeConsequences['order']['status'];
  readonly cancellationPending: boolean;
}): ExchangeConsequences['order'] => {
  const shared = {
    id,
    accountId: envelope.accountId,
    instrumentId: exchangeInstrumentId(envelope),
    side: envelope.side,
    quantity: envelope.quantity,
    timeInForce: envelope.timeInForce,
    status,
    cancellationPending,
  };
  return envelope.orderType === 'limit'
    ? {
        ...shared,
        orderType: envelope.orderType,
        limitPrice: envelope.limitPrice,
        worstPrice: envelope.worstPrice,
      }
    : {
        ...shared,
        orderType: envelope.orderType,
        limitPrice: envelope.limitPrice,
        worstPrice: envelope.worstPrice,
      };
};

const consequences = ({
  plan,
  envelope,
  evidence,
  actionId,
  orderRef,
  status,
  cancellationPending,
  fills,
  order,
}: {
  readonly plan: StoredPlan;
  readonly envelope: ExchangeEnvelopeV2;
  readonly evidence: readonly ExchangeEvidence[];
  readonly actionId: string;
  readonly orderRef: string;
  readonly status: ExchangeConsequences['order']['status'];
  readonly cancellationPending: boolean;
  readonly fills: readonly CountedFill[];
  readonly order: EvidenceOrder;
}): ExchangeConsequences | null => {
  const [first, ...rest] = evidence;
  if (first === undefined) return null;
  const latest = rest.reduce(laterItem(order), first);
  const bindingId = envelope.executionBinding.bindingId;
  return {
    executionPosture: latest.executionPosture,
    provenance: {
      bindingId,
      sourceSequence: order.provenanceSequence(latest),
      observedAt: latest.observedAt,
    },
    actionId,
    proposingPrincipalKind: plan.principalKind,
    proposingPrincipalId: plan.principalId,
    order: booksOrder({
      envelope,
      id: exchangeBooksOrderId({ bindingId, orderRef }),
      status,
      cancellationPending,
    }),
    fills: fills.map(({ payload }) => {
      const id = exchangeBooksFillId({ bindingId, fillRef: payload.fillRef });
      return {
        id,
        providerFillRef: payload.fillRef,
        quantity: payload.quantity,
        price: payload.price,
        fee: { id: exchangeBooksFeeId(id), amount: payload.fee, asset: payload.feeAsset },
      };
    }),
    ...(status === 'working' ? {} : { terminalSummary: { status } }),
  };
};

const interpretParsedEvidence = ({
  plan,
  envelope,
  parsed,
  facts,
  replayPrefixes,
}: {
  readonly plan: StoredPlan;
  readonly envelope: ExchangeEnvelopeV2;
  readonly parsed: readonly ExchangeEvidence[];
  readonly facts: InterpretationFacts;
  readonly replayPrefixes: boolean;
}): OutcomeInterpretation => {
  const order = evidenceOrder(facts.ordering);
  const accepted = ofKind(parsed, 'submission_accepted');
  const rejected = ofKind(parsed, 'submission_rejected');
  const statuses = ofKind(parsed, 'order_status');
  const fills = ofKind(parsed, 'fill');
  const { counted, contradicted: fillsContradicted } = countFills({
    fills,
    envelope,
    facts,
    order,
  });
  const latestStatus = latestValue(statuses, interpretedStatus, order.statusRank);
  const latestFilledQuantity = latestValue(
    statuses,
    (item) => item.payload.filledQuantity,
    order.statusRank,
  );
  const latestCancellation = latestValue(
    parsed.filter(isCancellation),
    (item) => item.kind,
    order.rank,
  );
  const correlationIds = distinct(
    [...accepted, ...rejected].map((item) => item.payload.correlationId),
  );
  const orderRefs = distinct(
    [...accepted, ...fills, ...statuses].map((item) => item.payload.orderRef),
  );

  const filled = sumDecimals(counted.map(({ payload }) => payload.quantity));
  const incurredFees = sumDecimals(counted.map(({ payload }) => payload.fee));
  const overfilled = compareDecimal(filled, envelope.quantity) === 1;
  const [actionId, ...otherActionIds] = correlationIds;
  const [venueOrderRef, ...otherOrderRefs] = orderRefs;
  const identityContested = otherActionIds.length > 0 || otherOrderRefs.length > 0;
  const posturesDisagree = postureDisputed(parsed, order);
  const fillsDisputed = fillsContradicted || overfilled;
  const statusUnsupported = terminalStatusWithoutCountedFills(latestStatus, filled);
  const filledCountMismatch =
    filledStatusCountMismatch(latestStatus, filled, envelope.quantity) ||
    terminalStatusDisagreesWithCountedFills({
      latestStatus,
      latestFilledQuantity,
      statuses,
      filled,
    });
  const submissionDisputed = rejectionDisputed({
    rejected: rejected.length > 0,
    accepted: accepted.length > 0,
    latestStatus,
  });
  const rejectionBesideLiveCancellation =
    rejected.length > 0 &&
    compareDecimal(filled, zero) === 0 &&
    latestCancellation.kind === 'agreed' &&
    latestCancellation.value !== 'cancellation_rejected';
  const evidencePostureDiffersFromPlan = parsed.some(
    (item) => item.executionPosture !== plan.executionPosture,
  );
  const priceBound = exchangePriceBound(envelope);
  const countedPriceOutsideBound = counted.some(({ payload }) => {
    const comparison = compareDecimal(payload.price, priceBound);
    return envelope.side === 'buy' ? comparison === 1 : comparison === -1;
  });
  const outsideEnvelopeBound =
    countedPriceOutsideBound || compareDecimal(incurredFees, envelope.feeBound) === 1;
  const missingSubmissionCorrelation = correlationIds.length === 0;
  const quantityDisagrees = fullFillDisagreesWithTerminalStatus(
    latestStatus,
    filled,
    envelope.quantity,
  );
  const outcomeUnknown =
    lookupNotFoundTiesTopRank(parsed, order) ||
    uncertaintyNotSuperseded(ofKind(parsed, 'uncertain'), [...statuses, ...fills], order);
  const cancellationContested = latestCancellation.kind === 'contested';
  const finishedDisagree =
    finishedStatusReopened(latestStatus, statuses) ||
    (replayPrefixes &&
      statuses.some(finished) &&
      booksChangeAfterClosing(
        positionPrefixes(parsed, order).map(
          (prefix) =>
            interpretParsedEvidence({
              plan,
              envelope,
              parsed: prefix,
              facts,
              replayPrefixes: false,
            }).books,
        ),
      ));
  const contradicted =
    fillsDisputed ||
    identityContested ||
    latestStatus.kind === 'contested' ||
    finishedDisagree ||
    cancellationContested ||
    statusUnsupported ||
    filledCountMismatch ||
    submissionDisputed ||
    rejectionBesideLiveCancellation ||
    missingSubmissionCorrelation ||
    quantityDisagrees ||
    outcomeUnknown ||
    posturesDisagree ||
    evidencePostureDiffersFromPlan ||
    outsideEnvelopeBound;
  const withholdTerminalBooks =
    fillsDisputed ||
    finishedDisagree ||
    statusUnsupported ||
    filledCountMismatch ||
    submissionDisputed ||
    rejectionBesideLiveCancellation ||
    quantityDisagrees ||
    outcomeUnknown ||
    cancellationContested ||
    outsideEnvelopeBound;

  const status = outcomeStatus({
    contradicted,
    rejected: rejected.length > 0,
    accepted: accepted.length > 0,
    latestStatus,
    filled,
    quantity: envelope.quantity,
  });
  const cancellation: OutcomeCancellation =
    latestCancellation.kind === 'agreed' ? cancellationOutcomes[latestCancellation.value] : 'none';
  const books =
    actionId === undefined ||
    identityContested ||
    posturesDisagree ||
    evidencePostureDiffersFromPlan
      ? null
      : consequences({
          plan,
          envelope,
          evidence: parsed,
          actionId,
          orderRef: venueOrderRef ?? actionId,
          status: withholdTerminalBooks
            ? 'working'
            : booksOrderStatus({ rejected: rejected.length > 0, latestStatus, filled }),
          cancellationPending: cancellation === 'pending',
          fills: counted,
          order,
        });

  return {
    status,
    financialResult: {
      filledQuantity: filled,
      unfilledQuantity: overfilled ? zero : subtractDecimal(envelope.quantity, filled),
      incurredFees,
    },
    objectiveMet: objectiveMet(status, envelope.completion, filled),
    exposure: outcomeExposure(status, counted, incurredFees),
    cancellation,
    books,
    observations: null,
  };
};

export const interpretExchangeEvidence = ({
  plan,
  envelope,
  evidence,
  facts,
}: {
  readonly plan: StoredPlan;
  readonly envelope: ExchangeEnvelopeV2;
  readonly evidence: readonly ProviderEvidence[];
  readonly facts: InterpretationFacts;
}): OutcomeInterpretation =>
  interpretParsedEvidence({
    plan,
    envelope,
    parsed: evidence.map(parseExchangeEvidence),
    facts,
    replayPrefixes: true,
  });
