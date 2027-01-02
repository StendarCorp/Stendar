import { randomBytes } from 'node:crypto';
import {
  ClientProtocolError,
  type Capabilities,
  type InvocationRequest,
  type Liveness,
  type QueryRequest,
  type RecoveryRequest,
  type RecoveryResult,
  type WaitRequest,
  type WaitResult,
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
import { offersRecovery } from './recovery.js';
import type {
  ChangeResult,
  ReadResult,
  SentChange,
  StoppedBeforeSend,
  UnacceptedAnswer,
} from './result.js';
import { changeKey, createSentChanges } from './sent-changes.js';
import { deliver, type Exchange, settle, type Settled } from './settle.js';
import { mismatchWith } from './versions.js';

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

export interface ChangeOptions<Contract extends AnyContract> extends CallIdentity {
  readonly agrees?: (output: OutputOf<Contract>) => boolean;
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
    options?: ChangeOptions<Contract>,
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

const observedAsAsked = (
  { record, lastObservedVersion }: WaitRequest,
  observed: Exclude<WaitResult, { readonly kind: 'invocation-rejected' }>,
): boolean =>
  observed.record.recordType === record.recordType &&
  observed.record.recordId === record.recordId &&
  (observed.kind === 'record-changed'
    ? observed.version.value > lastObservedVersion.value
    : observed.version.value === lastObservedVersion.value);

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
  let published: Capabilities | undefined;
  let recoveryOffered = false;

  const readCapabilities = async (): Promise<Capabilities> => {
    published = await wireFor({
      method: 'client.capabilities.read',
      body: {},
      requestId: mint('capabilities'),
    }).capabilities();
    known = descriptions?.of(published.catalogRevision);
    return published;
  };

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

  const foundForChange = async (
    operationId: string,
    operation: AnyClientOperation | undefined,
    afresh: boolean,
  ): Promise<Lookup> => {
    if (operation?.alwaysSent === false && recoversByIdempotencyKey(operation.contract.lifecycle)) {
      recoveryOffered = await offersRecovery(async () => published ?? readCapabilities());
    }
    return found(operationId, afresh);
  };

  const recoversByKey = (operation: AnyClientOperation | undefined, lookup: Lookup): boolean =>
    recoveryOffered &&
    operation !== undefined &&
    recoversByIdempotencyKey(operation.contract.lifecycle) &&
    lookup.kind === 'found' &&
    lookup.described.recovery === 'by-key';

  const exchange = async (
    { operationId, effect, operation, envelope, asking }: Call,
    lookup: Lookup,
    beforeSend?: (recoverable: boolean) => void,
  ): Promise<Exchange> => {
    const cleared = clear(operationId, effect, operation, lookup);
    if (cleared.kind === 'stopped') return cleared;
    const { requestId, idempotencyKey, input } = envelope;
    const keyed = idempotencyKey === undefined ? {} : { idempotencyKey };
    const reference = asking ?? cleared.reference;
    const invocation: InvocationRequest = { operation: reference, input, requestId, ...keyed };
    const mismatch = mismatchWith(operation, reference);
    const recoverable = idempotencyKey !== undefined && recoversByKey(operation, lookup);
    let wire: ClientProtocolClient;
    try {
      wire = wireFor({ method: operationId, body: invocation, requestId });
    } catch (cause) {
      return notSent(operationId, requestId, { kind: 'preparation-failed', cause });
    }
    try {
      beforeSend?.(recoverable);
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
      recoverable,
      ...(mismatch === undefined ? {} : { mismatch }),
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
    const outcome = Promise.withResolvers<ChangeOutcome>();
    const dispatch = async () =>
      exchange(call, await lookup(), (recoverable) => {
        sending?.({ operationId, requestId, recoverable, ...keyed }, outcome.promise);
      });
    const settleChange = (exchanged: Exchange): ChangeResult<Contract> => {
      const settled = settleExchange(exchanged, operationId, accept);
      if (exchanged.kind === 'stopped') return exchanged.result;
      const { delivery: _delivery, ...change } = exchanged;
      const unknown = ({ fault }: UnacceptedAnswer): ChangeResult<Contract> => ({
        ...change,
        kind: 'outcome-unknown',
        fault,
      });
      if (settled.kind === 'faulty') return unknown(settled);
      if (settled.kind !== 'rejected') return settled;
      const { rejection } = settled;
      return rejection.kind === 'disclosure-failure' || !rejectionChangedNothing(rejection.code)
        ? unknown({ fault: { kind: 'withheld', rejection } })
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
    change: async (operation, asked, { agrees = () => true, ...identity } = {}) => {
      const { contract, alwaysSent } = operation;
      const { operationId } = contract;
      return sendChange(
        {
          operationId,
          effect: 'change',
          operation,
          envelope: durableEnvelope(contract, asked, identity),
        },
        () => foundForChange(operationId, operation, alwaysSent),
        identity.idempotencyKey,
        (answer) => {
          const accepted = operation.accept(asked, answer);
          return accepted.kind === 'accepted' && !agrees(accepted.output)
            ? { kind: 'answers-something-else' }
            : accepted;
        },
      );
    },
    liveness: async () =>
      wireFor({ method: 'client.liveness', body: {}, requestId: mint('live') }).liveness(),
    capabilities: readCapabilities,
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
      if (observed.kind === 'invocation-rejected') return observed;
      if (!observedAsAsked(request, observed)) {
        throw new ClientProtocolError({
          status: 200,
          code: 'MALFORMED_RESPONSE',
          message: 'the daemon answered a wait with another record or an impossible version',
        });
      }
      if (observed.kind === 'record-unchanged') return observed;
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
        const mismatch = mismatchWith(operation, { contractVersion, contractDigest });
        const exchanged: Exchange = {
          kind: 'sent',
          operationId,
          requestId,
          recoverable: false,
          ...(mismatch === undefined ? {} : { mismatch }),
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
        const lookup = await foundForChange(
          operationId,
          operation,
          operation?.alwaysSent === true || mismatchWith(operation, asking) !== undefined,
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
