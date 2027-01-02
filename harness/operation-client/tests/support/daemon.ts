import type {
  ClientProtocolRequest,
  InvocationRequest,
  QueryRequest,
} from '@stendar/client-protocol';
import { createClientProtocolClient } from '@stendar/client-wire';
import type { OperationReference } from '@stendar/control/contracts/domain-envelopes';
import { publishedOperationReference } from '@stendar/control/contracts/assembly';
import {
  type ChangeOutcome,
  createOperationClient,
  type OperationClientPorts,
  type SignedMessage,
} from '../../src/client.js';
import type { SentChange } from '../../src/result.js';
import { clientOperations } from '../../src/operations/index.js';

interface Sent {
  readonly route: 'invoke' | 'query';
  readonly requestId: string;
  readonly idempotencyKey?: string;
  readonly input: unknown;
  readonly reference?: OperationReference;
}

type Body = Readonly<Record<string, unknown>>;

export type Respond = (sent: Sent) => Body | Promise<Body>;

const trace = (requestId: string) => ({
  revision: 'trace-correlation.v1',
  kind: 'trace-correlation',
  traceId: 'trace_1',
  requestId,
});

export const answers =
  (output: unknown): Respond =>
  ({ requestId }) => ({
    revision: 'normalized-invocation-result.v1',
    kind: 'normalized-result',
    output,
    trace: trace(requestId),
  });

export const answersAnotherRequest =
  (output: unknown): Respond =>
  () => ({
    revision: 'normalized-invocation-result.v1',
    kind: 'normalized-result',
    output,
    trace: trace('request-of-someone-else'),
  });

export const rejects =
  (code: string): Respond =>
  ({ requestId }) => ({
    revision: 'invocation-rejected.v1',
    kind: 'invocation-rejected',
    code,
    retryable: false,
    fieldIssues: [],
    nextActions: [],
    trace: trace(requestId),
  });

export const failsDisclosure: Respond = ({ requestId }) => ({
  revision: 'disclosure-failure.v1',
  kind: 'disclosure-failure',
  code: 'DISCLOSURE_FAILED',
  diagnosticReference: 'diagnostic_1',
  trace: trace(requestId),
});

export const fails =
  (cause: Error): Respond =>
  () =>
    Promise.reject(cause);

const operationNamed = (operationId: string) => {
  const operation = clientOperations.find(({ contract }) => contract.operationId === operationId);
  if (operation === undefined) throw new TypeError(`no operation ${operationId}`);
  return operation;
};

const referenceOf = (operationId: string): OperationReference =>
  publishedOperationReference(operationNamed(operationId).contract);

export interface World {
  readonly described?: (operationId: string) => Body | Promise<Body>;
  readonly respond: Respond;
  readonly waited?: Body;
  readonly catalogRevision?: () => string;
  readonly facilities?: readonly string[] | Error;
  readonly ports?: Partial<OperationClientPorts>;
}

export const describes =
  (change: Partial<OperationReference> = {}, artifact?: unknown) =>
  (operationId: string): Body => ({
    kind: 'operation-described',
    contract: { ...referenceOf(operationId), ...change },
    artifact: artifact ?? {
      stateEffect: operationNamed(operationId).contract.stateEffect,
      lifecycle: operationNamed(operationId).contract.lifecycle,
    },
  });

const invoked = ({ operation, input, requestId, idempotencyKey }: InvocationRequest): Sent => {
  if (requestId === undefined) throw new TypeError('the invocation carries no request id');
  return {
    route: 'invoke',
    requestId,
    input,
    reference: operation,
    ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
  };
};

const queried = ({ requestId, arguments: input }: QueryRequest): Sent => ({
  route: 'query',
  requestId,
  input,
});

const capabilitiesOf = (catalogRevision: string, facilities: readonly string[]): Body => ({
  kind: 'capabilities',
  selectedMajor: 1,
  runtimeInstanceId: 'runtime_1',
  catalogRevision,
  limits: { requestBytes: 1, responseBytes: 1, maximumWaitMs: 1 },
  facilities,
  ceremonyMethods: [],
  operations: [],
});

export const world = ({
  described = describes(),
  respond,
  waited,
  catalogRevision = () => 'catalog_1',
  facilities = ['describe', 'invoke', 'query', 'recover', 'wait'],
  ports = {},
}: World) => {
  const sent: Sent[] = [];
  const looked: string[] = [];
  const signed: SignedMessage[] = [];
  const flights: { readonly change: SentChange; readonly outcome?: ChangeOutcome }[] = [];
  const answer = async (request: ClientProtocolRequest): Promise<unknown> => {
    if (request.kind === 'describe') {
      looked.push(request.operationId);
      return described(request.operationId);
    }
    if (request.kind === 'capabilities') {
      if (facilities instanceof Error) throw facilities;
      return capabilitiesOf(catalogRevision(), facilities);
    }
    if (request.kind === 'wait' && waited !== undefined) return waited;
    if (request.kind !== 'invoke' && request.kind !== 'query') {
      throw new TypeError(`unexpected ${request.kind}`);
    }
    const received =
      request.kind === 'invoke' ? invoked(request.invocation) : queried(request.query);
    sent.push(received);
    return respond(received);
  };
  const open = () =>
    createOperationClient({
      wireFor: (message) => {
        signed.push(message);
        return createClientProtocolClient({
          protocolMajor: 1,
          transport: {
            request: async (request) => ({ status: 200, body: await answer(request) }),
          },
        });
      },
      sending: (change, outcome) => {
        const flight: { change: SentChange; outcome?: ChangeOutcome } = { change };
        flights.push(flight);
        void outcome.then((settled) => {
          flight.outcome = settled;
        });
      },
      ...ports,
    });
  return { client: open(), open, sent, looked, signed, flights };
};
