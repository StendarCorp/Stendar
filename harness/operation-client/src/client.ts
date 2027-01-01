import { randomBytes } from 'node:crypto';
import type {
  Capabilities,
  InvocationRequest,
  Liveness,
  QueryRequest,
  RecoveryRequest,
  RecoveryResult,
  WaitRequest,
  WaitResult,
} from '@stendar/client-protocol';
import type { ClientProtocolClient } from '@stendar/client-wire';
import { recoversByIdempotencyKey, rejectionChangedNothing } from '@stendar/control/contracts';
import type { OperationReference } from '@stendar/control/contracts/domain-envelopes';
import { z } from 'zod';
import type { DescribedOperation, Effect, OperationDescriptions } from './descriptions.js';
import { clear, type Lookup, lookUp, notSent } from './lookup.js';
import type {
  AcceptedAnswer,
  AnyClientOperation,
  AnyContract,
  Asked,
  ChangeContract,
  ClientOperation,
  OutputOf,
  ReadContract,
} from './operation.js';
import { clientOperationFor } from './operations/index.js';
import type {
  AnswerFault,
  ChangeResult,
  ReadResult,
  SentChange,
  StoppedBeforeSend,
} from './result.js';
import { changeKey, createSentChanges } from './sent-changes.js';
import { deliver, type Exchange, settle, type Settled } from './settle.js';
import { misfitOf } from './versions.js';

export interface SignedMessage {
  readonly method: string;
  readonly body: unknown;
  readonly requestId: string;
}

export type ChangeOutcome = ChangeResult<AnyContract>['kind'];

export interface OperationClientPorts {
  readonly wireFor: (message: SignedMessage) => ClientProtocolClient;
  readonly descriptions?: OperationDescriptions;
  readonly sending?: (change: SentChange, outcome: Promise<ChangeOutcome>) => void;
}

export interface CallIdentity {
  readonly requestId?: string;
  readonly idempotencyKey?: string;
}

export type NamedResult = ReadResult<AnyContract> | ChangeResult<AnyContract>;

type Numbered<Request extends { readonly requestId: string }> = Omit<Request, 'requestId'> &
  Pick<CallIdentity, 'requestId'>;

export type NamedQuery = Numbered<QueryRequest>;

export type Description =
  | (Pick<DescribedOperation, 'reference' | 'recovery'> & { readonly kind: 'described' })
  | StoppedBeforeSend;

export type ObservedWait =
  | Exclude<WaitResult, { readonly kind: 'record-changed' }>
  | Omit<Extract<WaitResult, { readonly kind: 'record-changed' }>, 'value'>;

export const namedCalls = Symbol('calls by operation name');

interface NamedCalls {
  readonly query: (query: NamedQuery) => Promise<ReadResult<AnyContract>>;
  readonly invoke: (
    reference: OperationReference,
    input: unknown,
    identity: CallIdentity,
  ) => Promise<NamedResult>;
}

export interface OperationClient {
  readonly read: <Contract extends ReadContract>(
    operation: ClientOperation<Contract>,
    asked: Asked<Contract>,
  ) => Promise<ReadResult<Contract>>;
  readonly change: <Contract extends ChangeContract>(
    operation: ClientOperation<Contract>,
    asked: Asked<Contract>,
    identity?: CallIdentity,
  ) => Promise<ChangeResult<Contract>>;
  readonly liveness: () => Promise<Liveness>;
  readonly capabilities: () => Promise<Capabilities>;
  readonly describe: (operationId: string) => Promise<Description>;
  readonly recover: (recovery: Numbered<RecoveryRequest>) => Promise<RecoveryResult>;
  readonly wait: (wait: Numbered<WaitRequest>) => Promise<ObservedWait>;
  readonly [namedCalls]: NamedCalls;
}

const mint = (prefix: string): string => `${prefix}-${randomBytes(16).toString('hex')}`;

const asRead = <Contract extends AnyContract>(
  operationId: string,
  settled: Settled<Contract>,
): ReadResult<Contract> =>
  settled.kind === 'faulty' ? { ...settled, kind: 'unreadable', operationId } : settled;

interface Envelope {
  readonly requestId: string;
  readonly idempotencyKey?: string;
  readonly input: unknown;
}

const InputFieldsSchema = z.record(z.string(), z.unknown());
const KeyedInputSchema = z.object({ idempotencyKey: z.string() }).loose();

const durableEnvelope = (
  { execution, operationId }: AnyContract,
  asked: unknown,
  identity: CallIdentity,
): Envelope => {
  const requestId = identity.requestId ?? mint('request');
  if (execution.kind !== 'durable') return { requestId, input: asked };
  const idempotencyKey = identity.idempotencyKey ?? mint(operationId);
  return {
    requestId,
    idempotencyKey,
    input: { ...InputFieldsSchema.parse(asked), idempotencyKey, callerRequestId: requestId },
  };
};

const effectOf = ({ stateEffect }: AnyContract): Effect =>
  stateEffect.kind === 'read' ? 'read' : 'change';

const acceptedBy =
  (operation: AnyClientOperation | undefined, input: unknown) =>
  (answer: unknown): AcceptedAnswer<unknown> =>
    operation === undefined
      ? { kind: 'breaks-contract', cause: new TypeError('this client holds no contract for it') }
      : operation.acceptInput(input, answer);

interface Call {
  readonly operationId: string;
  readonly effect: Effect;
  readonly operation: AnyClientOperation | undefined;
  readonly envelope: Envelope;
  readonly asking?: OperationReference;
}

export const createOperationClient = (ports: OperationClientPorts): OperationClient => {
  const { wireFor, descriptions, sending } = ports;
  const sent = createSentChanges();
  let known: ReturnType<OperationDescriptions['of']> | undefined;

  const found = async (operationId: string, afresh: boolean): Promise<Lookup> => {
    const requestId = mint('describe');
    const catalog = known;
    const described = afresh ? undefined : catalog?.get(operationId);
    if (described !== undefined) return { kind: 'found', requestId, described };
    const lookup = await lookUp(
      (id) => wireFor({ method: 'client.operation.describe', body: {}, requestId: id }),
      operationId,
      requestId,
    );
    if (lookup.kind === 'found' && lookup.described.blocked === undefined) {
      catalog?.set(operationId, lookup.described);
    }
    return lookup;
  };

  const exchange = async (
    { operationId, effect, operation, envelope, asking }: Call,
    lookup: Lookup,
    beforeSend?: () => void,
  ): Promise<Exchange> => {
    const cleared = clear(operationId, effect, operation, lookup);
    if (cleared.kind === 'stopped') return cleared;
    const { requestId, idempotencyKey, input } = envelope;
    const keyed = idempotencyKey === undefined ? {} : { idempotencyKey };
    const reference = asking ?? cleared.reference;
    const invocation: InvocationRequest = { operation: reference, input, requestId, ...keyed };
    const misfit = misfitOf(operation, reference);
    let wire: ClientProtocolClient;
    try {
      wire = wireFor({ method: operationId, body: invocation, requestId });
    } catch (cause) {
      return notSent(operationId, requestId, { kind: 'preparation-failed', cause });
    }
    try {
      beforeSend?.();
    } catch (cause) {
      if (operation?.alwaysSent !== true) {
        return notSent(operationId, requestId, { kind: 'preparation-failed', cause });
      }
    }
    return {
      kind: 'sent',
      operationId,
      requestId,
      ...keyed,
      ...(misfit === undefined ? {} : { misfit }),
      delivery: await deliver(() => wire.invoke(invocation)),
    };
  };

  const settleExchange = <Contract extends AnyContract>(
    exchanged: Exchange,
    operationId: string,
    accept: (answer: unknown) => AcceptedAnswer<OutputOf<Contract>>,
  ): Settled<Contract> => {
    const settled = settle<Contract>(exchanged, accept);
    if (
      settled.kind === 'rejected' &&
      ['OPERATION_VERSION_STALE', 'OPERATION_DIGEST_STALE'].includes(settled.rejection.code)
    ) {
      known?.delete(operationId);
    }
    return settled;
  };

  const sendRead = async <Contract extends AnyContract>(
    call: Call,
    lookup: Lookup,
    accept: (answer: unknown) => AcceptedAnswer<OutputOf<Contract>>,
  ): Promise<ReadResult<Contract>> =>
    asRead(
      call.operationId,
      settleExchange(await exchange(call, lookup), call.operationId, accept),
    );

  const sendChange = async <Contract extends AnyContract>(
    call: Call,
    lookup: () => Promise<Lookup>,
    chosenKey: string | undefined,
    accept: (answer: unknown) => AcceptedAnswer<OutputOf<Contract>>,
  ): Promise<ChangeResult<Contract>> => {
    const { operationId, operation, envelope } = call;
    const { requestId, idempotencyKey, input } = envelope;
    const keyed = idempotencyKey === undefined ? {} : { idempotencyKey };
    const recoverable =
      idempotencyKey !== undefined &&
      operation !== undefined &&
      recoversByIdempotencyKey(operation.contract.lifecycle);
    const outcome = Promise.withResolvers<ChangeOutcome>();
    const dispatch = async () =>
      exchange(call, await lookup(), () => {
        sending?.({ operationId, requestId, recoverable, ...keyed }, outcome.promise);
      });
    const settleChange = (exchanged: Exchange): ChangeResult<Contract> => {
      const settled = settleExchange(exchanged, operationId, accept);
      const unknown = (sentId: string, fault: AnswerFault): ChangeResult<Contract> => ({
        kind: 'outcome-unknown',
        operationId,
        requestId: sentId,
        recoverable,
        ...(exchanged.kind === 'sent' && exchanged.idempotencyKey !== undefined
          ? { idempotencyKey: exchanged.idempotencyKey }
          : {}),
        fault,
      });
      if (settled.kind === 'faulty') return unknown(settled.requestId, settled.fault);
      if (settled.kind !== 'rejected') return settled;
      const { rejection } = settled;
      return rejection.kind === 'disclosure-failure' || !rejectionChangedNothing(rejection.code)
        ? unknown(settled.requestId, { kind: 'withheld', rejection })
        : { ...settled, rejection };
    };
    const sendOnce = async (): Promise<ChangeResult<Contract>> => {
      let key: string;
      try {
        key = changeKey({ operationId, input, chosenKey });
      } catch (cause) {
        return settleChange(notSent(operationId, requestId, { kind: 'preparation-failed', cause }));
      }
      return sent.once(key, dispatch, settleChange);
    };
    const result =
      operation?.alwaysSent === true ? settleChange(await dispatch()) : await sendOnce();
    outcome.resolve(result.kind);
    return result;
  };

  return {
    read: async (operation, asked) => {
      const { operationId } = operation.contract;
      return sendRead(
        {
          operationId,
          effect: 'read',
          operation,
          envelope: { requestId: mint('request'), input: asked },
        },
        await found(operationId, false),
        (answer) => operation.accept(asked, answer),
      );
    },
    change: async (operation, asked, identity = {}) => {
      const { contract, alwaysSent } = operation;
      const { operationId } = contract;
      return sendChange(
        {
          operationId,
          effect: 'change',
          operation,
          envelope: durableEnvelope(contract, asked, identity),
        },
        () => found(operationId, alwaysSent),
        identity.idempotencyKey,
        (answer) => operation.accept(asked, answer),
      );
    },
    liveness: async () =>
      wireFor({ method: 'client.liveness', body: {}, requestId: mint('live') }).liveness(),
    capabilities: async () => {
      const capabilities = await wireFor({
        method: 'client.capabilities.read',
        body: {},
        requestId: mint('capabilities'),
      }).capabilities();
      known = descriptions?.of(capabilities.catalogRevision);
      return capabilities;
    },
    describe: async (operationId) => {
      const lookup = await found(operationId, false);
      if (lookup.kind === 'stopped') return lookup.result;
      const { reference, recovery } = lookup.described;
      return { kind: 'described', reference, recovery };
    },
    recover: async (recovery) => {
      const request: RecoveryRequest = {
        ...recovery,
        requestId: recovery.requestId ?? mint('recover'),
      };
      return wireFor({
        method: request.operationId,
        body: request,
        requestId: request.requestId,
      }).recover(request);
    },
    wait: async (wait) => {
      const request: WaitRequest = { ...wait, requestId: wait.requestId ?? mint('wait') };
      const observed = await wireFor({
        method: 'client.record.wait',
        body: request,
        requestId: request.requestId,
      }).wait(request);
      if (observed.kind !== 'record-changed') return observed;
      const { kind, record, version } = observed;
      return { kind, record, version };
    },
    [namedCalls]: {
      query: async (query) => {
        const { queryKind: operationId, contractVersion, contractDigest } = query;
        const operation = clientOperationFor(operationId);
        const requestId = query.requestId ?? mint('query');
        const request: QueryRequest = { ...query, requestId };
        let wire: ClientProtocolClient;
        try {
          wire = wireFor({ method: operationId, body: request, requestId });
        } catch (cause) {
          return notSent(operationId, requestId, { kind: 'preparation-failed', cause }).result;
        }
        const misfit = misfitOf(operation, { contractVersion, contractDigest });
        const exchanged: Exchange = {
          kind: 'sent',
          operationId,
          requestId,
          ...(misfit === undefined ? {} : { misfit }),
          delivery: await deliver(() => wire.query(request)),
        };
        return asRead(
          operationId,
          settleExchange<AnyContract>(
            exchanged,
            operationId,
            acceptedBy(operation, query.arguments),
          ),
        );
      },
      invoke: async (asking, input, identity) => {
        const { operationId } = asking;
        const operation = clientOperationFor(operationId);
        const lookup = await found(
          operationId,
          operation?.alwaysSent === true || misfitOf(operation, asking) !== undefined,
        );
        const readsOnly =
          lookup.kind === 'found' &&
          lookup.described.effect === 'read' &&
          (operation === undefined || effectOf(operation.contract) === 'read');
        const effect = readsOnly ? 'read' : 'change';
        const call: Call = {
          operationId,
          effect,
          operation,
          asking,
          envelope: { requestId: mint('request'), ...identity, input },
        };
        const accept = acceptedBy(operation, input);
        return effect === 'read'
          ? sendRead<AnyContract>(call, lookup, accept)
          : sendChange<AnyContract>(
              call,
              () => Promise.resolve(lookup),
              identity.idempotencyKey ?? KeyedInputSchema.safeParse(input).data?.idempotencyKey,
              accept,
            );
      },
    },
  };
};
