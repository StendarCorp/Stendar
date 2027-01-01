import { Effect } from 'effect';
import { z } from 'zod';
import type { QueryResult } from '@stendar/client-protocol';
import { createClientProtocolClient } from '@stendar/client-wire';
import type { OperationDispatcher } from '@stendar/control/contracts/assembly';
import type { VerifiedPrincipalContext } from '@stendar/control/contracts/domain-envelopes';
import {
  DAEMON_CLIENT_PROTOCOL_LIMITS,
  daemonQueryFacility,
} from '../../src/composition/daemon.js';
import { startTlsLocalIpcTestListener } from '../fixtures/redesign/tls-local-ipc-listener.js';

export interface QueryRouteRequest {
  readonly secret: string;
  readonly operationId: string;
  readonly arguments: Readonly<Record<string, unknown>>;
  readonly cursor?: string;
}

export type QueryThroughRoute = (request: QueryRouteRequest) => Promise<QueryResult>;

export const alteredInTransit = (cursor: string): string =>
  `${cursor.slice(0, -1)}${cursor.endsWith('0') ? '1' : '0'}`;

const ContinuedOutputSchema = z.looseObject({ nextCursor: z.string().nullable() });

const normalizedOutputOf = (result: QueryResult): unknown => {
  if (result.kind !== 'normalized-result') throw new Error(JSON.stringify(result));
  return result.output;
};

export const outputsOfEveryPage = async (
  query: QueryThroughRoute,
  firstPage: Omit<QueryRouteRequest, 'cursor'>,
  maximumPages: number,
): Promise<readonly unknown[]> => {
  const outputs: unknown[] = [];
  let cursor: string | null = null;
  do {
    const output = normalizedOutputOf(
      await query({ ...firstPage, ...(cursor === null ? {} : { cursor }) }),
    );
    outputs.push(output);
    cursor = ContinuedOutputSchema.parse(output).nextCursor;
  } while (cursor !== null && outputs.length < maximumPages);
  return outputs;
};

const unserved = async (): Promise<never> => {
  throw new Error('the query route serves only queries');
};

export const withQueryRoute = async <A>(
  input: {
    readonly dispatcher: Pick<OperationDispatcher, 'describe' | 'invocationOutcome' | 'query'>;
    readonly credentials: ReadonlyMap<string, VerifiedPrincipalContext>;
  },
  run: (query: QueryThroughRoute) => Promise<A>,
): Promise<A> => {
  const listener = await startTlsLocalIpcTestListener({
    authenticate: (credential) =>
      credential.kind === 'non-human-credential'
        ? input.credentials.get(credential.secret)
        : undefined,
    protocolMajor: 1,
    catalogRevision: 'catalog_query_route',
    ...DAEMON_CLIENT_PROTOCOL_LIMITS,
    facilities: ['query'],
    ceremonyMethods: [],
    ceremony: unserved,
    describe: () => undefined,
    invocationExecutionShape: () => undefined,
    invocationOutcome: input.dispatcher.invocationOutcome,
    invoke: unserved,
    ...daemonQueryFacility({ dispatcher: input.dispatcher, run: Effect.runPromise }),
    recover: unserved,
    wait: unserved,
  });
  let requestNumber = 0;
  try {
    return await run(async (request) => {
      const principal = input.credentials.get(request.secret);
      const published =
        principal === undefined
          ? undefined
          : input.dispatcher.describe(request.operationId, principal);
      if (published === undefined) {
        throw new Error(
          `${request.operationId} is not described to the ${request.secret} credential`,
        );
      }
      requestNumber += 1;
      return createClientProtocolClient({
        protocolMajor: 1,
        transport: listener.transport({ kind: 'non-human-credential', secret: request.secret }),
      }).query({
        queryKind: published.operationId,
        contractVersion: published.contractVersion,
        contractDigest: published.contractDigest,
        arguments: request.arguments,
        ...(request.cursor === undefined ? {} : { cursor: request.cursor }),
        requestId: `query-route-${String(requestNumber)}`,
      });
    });
  } finally {
    await listener.close();
  }
};
