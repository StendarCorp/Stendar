import {
  classifyClientProtocolFailure,
  ClientProtocolError,
  type InvocationResult,
} from '@stendar/client-protocol';
import { releaseAnswer } from './answered.js';
import type { AcceptedAnswer, AnyContract, OutputOf } from './operation.js';
import type {
  AnswerFault,
  ReadResult,
  StoppedBeforeSend,
  UnacceptedAnswer,
  VersionMismatch,
} from './result.js';

export type Delivery =
  | { readonly kind: 'answered'; readonly answer: InvocationResult }
  | { readonly kind: 'failed'; readonly cause: unknown };

export type Exchange =
  | { readonly kind: 'stopped'; readonly result: StoppedBeforeSend }
  | {
      readonly kind: 'sent';
      readonly operationId: string;
      readonly requestId: string;
      readonly idempotencyKey?: string;
      readonly recoverable: boolean;
      readonly mismatch?: VersionMismatch;
      readonly delivery: Delivery;
    };

interface Faulty extends UnacceptedAnswer {
  readonly kind: 'faulty';
  readonly requestId: string;
}

export type Settled<Contract extends AnyContract> =
  | Exclude<ReadResult<Contract>, { readonly kind: 'unreadable' }>
  | Faulty;

export const deliver = async (send: () => Promise<InvocationResult>): Promise<Delivery> => {
  try {
    return { kind: 'answered', answer: await send() };
  } catch (cause) {
    return { kind: 'failed', cause };
  }
};

export const settle = <Contract extends AnyContract>(
  exchange: Exchange,
  accept: (answer: unknown) => AcceptedAnswer<OutputOf<Contract>>,
): Settled<Contract> => {
  if (exchange.kind === 'stopped') return exchange.result;
  const { operationId, requestId, delivery, mismatch } = exchange;
  const faulty = (fault: AnswerFault): Faulty => ({
    kind: 'faulty',
    requestId,
    fault,
    ...(mismatch === undefined ? {} : { mismatch }),
  });
  if (delivery.kind === 'failed') {
    const { cause } = delivery;
    const dispatch = classifyClientProtocolFailure(cause);
    if (dispatch === 'not-sent') {
      return { kind: 'not-sent', operationId, requestId, because: { kind: 'transport', cause } };
    }
    return dispatch === 'refused' && cause instanceof ClientProtocolError
      ? { kind: 'denied', operationId, requestId, refusal: cause }
      : faulty({ kind: 'lost', cause });
  }
  const { answer } = delivery;
  if (answer.trace.requestId !== requestId) {
    return faulty({ kind: 'answers-another-request', answeredRequestId: answer.trace.requestId });
  }
  if (answer.kind !== 'normalized-result') {
    return { kind: 'rejected', operationId, requestId, rejection: answer };
  }
  const accepted = accept(answer.output);
  return accepted.kind === 'accepted'
    ? {
        kind: accepted.outcome.kind,
        operationId,
        requestId,
        answer: releaseAnswer<Contract>({ operationId, requestId, output: accepted.output }),
      }
    : faulty(accepted);
};
