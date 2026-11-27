import { Effect } from 'effect';
import type { ObservationBatch } from '@stendar/control/books';
import type {
  ProtectedSecretHandleCustody,
  ProviderHttpTransport,
} from '@stendar/control/resources';
import type {
  CONNECTION_RAILS,
  ConnectionEnrollmentVerifier,
  ConnectionRecord,
  ConnectionObservationReader,
  ConnectionSigner,
  ObservationRead,
} from '@stendar/connections';
import type { CoinbaseBindingClient } from '@stendar/feature-exchange/assembly';
import {
  COINBASE_CONNECTOR_ID,
  COINBASE_RECONCILIATION_MINIMUM_INTERVAL_MILLISECONDS,
  coinbaseBalanceSnapshotBatch,
  coinbaseBooksAccountId,
} from '@stendar/provider-coinbase';
import {
  makeCoinbaseAuthorization,
  makeCoinbaseReadClient,
  makeCoinbaseTradeClient,
  verifyCoinbaseEnrollment,
} from '@stendar/provider-coinbase/assembly';

interface CoinbaseConnectionInput {
  readonly transportFor: (rail: (typeof CONNECTION_RAILS)[number]) => ProviderHttpTransport;
  readonly nowMilliseconds: () => Effect.Effect<number>;
}

const readClientFor = (
  input: CoinbaseConnectionInput,
  request: {
    readonly rail: (typeof CONNECTION_RAILS)[number];
    readonly keyName: string;
    readonly sign: ConnectionSigner;
  },
) => {
  const transport = input.transportFor(request.rail);
  return makeCoinbaseReadClient({
    rail: request.rail,
    transport,
    authorization: makeCoinbaseAuthorization({
      keyName: request.keyName,
      signer: request.sign,
      nowMilliseconds: input.nowMilliseconds,
    }),
  });
};

export const coinbaseEnrollmentVerifier = (
  input: CoinbaseConnectionInput,
): ConnectionEnrollmentVerifier => ({
  connectorId: COINBASE_CONNECTOR_ID,
  verify: ({ rail, keyName, sign, confirmedSettlementAsset }) =>
    Effect.map(
      verifyCoinbaseEnrollment(readClientFor(input, { rail, keyName, sign }), {
        confirmedSettlementAsset,
      }),
      (verification) =>
        verification.kind === 'verified'
          ? {
              kind: 'verified',
              providerAccountRef: verification.portfolioUuid,
              accountKind: verification.portfolioType,
              booksAccountId: coinbaseBooksAccountId(rail, verification.portfolioUuid),
              settlementAsset: verification.settlementAsset,
              permissions: verification.permissions,
            }
          : { kind: 'failed', reason: verification.reason },
    ),
});

const emptyBatch: ObservationBatch = {
  accounts: [],
  instruments: [],
  cash: [],
  holdings: [],
  balances: [],
  completeBalanceSnapshots: [],
};

const readFailed = (
  reason: Extract<ObservationRead, { readonly kind: 'failed' }>['reason'],
): ObservationRead => ({ kind: 'failed', reason });

export const coinbaseObservationReader = (
  input: CoinbaseConnectionInput,
): ConnectionObservationReader => ({
  connectorId: COINBASE_CONNECTOR_ID,
  read: ({ connection, sign, observedAt }) => {
    const client = readClientFor(input, {
      rail: connection.rail,
      keyName: connection.credential.keyName,
      sign,
    });
    return Effect.gen(function* () {
      const granted = yield* client.keyPermissions();
      const permissions = {
        canView: granted.canView,
        canTrade: granted.canTrade,
        canTransfer: granted.canTransfer,
      };
      if (granted.portfolioUuid !== connection.accountBinding.providerAccountRef) {
        return {
          kind: 'snapshot',
          providerAccountRef: granted.portfolioUuid,
          permissions,
          batch: emptyBatch,
        } satisfies ObservationRead;
      }
      const listing = yield* client.listAccounts({ portfolioUuid: granted.portfolioUuid });
      return {
        kind: 'snapshot',
        providerAccountRef: granted.portfolioUuid,
        permissions,
        batch: coinbaseBalanceSnapshotBatch({
          bindingId: connection.connectionId,
          listing,
          observedAt,
        }),
      } satisfies ObservationRead;
    }).pipe(
      Effect.catchTags({
        CoinbaseRequestFailed: (failure) =>
          Effect.succeed(
            readFailed(
              failure.reason === 'credential_rejected'
                ? 'credential_rejected'
                : 'provider_unreachable',
            ),
          ),
        CoinbaseSnapshotTooLarge: () => Effect.succeed(readFailed('snapshot_too_large')),
      }),
    );
  },
});

const ORDER_LOOKUP_THROTTLED = { _tag: 'CoinbaseOrderLookupThrottled' } as const;

const throttledOrderLookups = (
  client: CoinbaseBindingClient,
  nowMilliseconds: () => Effect.Effect<number>,
): CoinbaseBindingClient => {
  const lastLookupAt = new Map<string, number>();
  return {
    ...client,
    historicalOrder: (orderId) =>
      Effect.flatMap(nowMilliseconds(), (now) => {
        for (const [listed, at] of lastLookupAt) {
          if (now - at >= COINBASE_RECONCILIATION_MINIMUM_INTERVAL_MILLISECONDS) {
            lastLookupAt.delete(listed);
          }
        }
        const previous = lastLookupAt.get(orderId);
        if (previous === undefined || now < previous) lastLookupAt.set(orderId, now);
        if (previous !== undefined) return Effect.fail(ORDER_LOOKUP_THROTTLED);
        return client.historicalOrder(orderId);
      }),
  };
};

export const coinbaseBindingClientFor =
  (input: {
    readonly transportFor: (rail: (typeof CONNECTION_RAILS)[number]) => ProviderHttpTransport;
    readonly custody: ProtectedSecretHandleCustody;
    readonly nowMilliseconds: () => Effect.Effect<number>;
  }) =>
  (connection: ConnectionRecord): CoinbaseBindingClient => {
    const { rail } = connection;
    const transport = input.transportFor(rail);
    const authorization = makeCoinbaseAuthorization({
      keyName: connection.credential.keyName,
      signer: (payload) =>
        input.custody.signWithHandle({
          purpose: 'provider-credential',
          handle: connection.credential.handle,
          payload,
          encoding: 'ieee-p1363',
        }),
      nowMilliseconds: input.nowMilliseconds,
    });
    const read = makeCoinbaseReadClient({ rail, transport, authorization });
    const trade = makeCoinbaseTradeClient({ rail, transport, authorization });
    return throttledOrderLookups({ ...read, ...trade }, input.nowMilliseconds);
  };
