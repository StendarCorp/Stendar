import {
  mismatchOf,
  type AnswerFault,
  type Answered,
  type AnyContract,
  type Asked,
  type ChangeContract,
  type ChangeResult,
  type ClientOperation,
  type OperationClient,
  type ReadContract,
  type ReadResult,
  type StoppedBeforeSend,
} from '@stendar/operation-client';
import type {
  DisclosureFailure,
  InvocationRejected,
} from '@stendar/control/contracts/domain-envelopes';
import { posixCommand } from '@stendar/control/contracts/shell-words';
import { TerminationReceived } from '@stendar/control/resources/termination';
import { Effect } from 'effect';
import { LookupFailed, UnacceptedAnswer, unconfirmedChange } from './outcome-unknown.js';

export interface CheckedConnection {
  readonly client: OperationClient;
}

export type Turned =
  | { readonly kind: 'rejected'; readonly rejection: InvocationRejected | DisclosureFailure }
  | Extract<StoppedBeforeSend, { readonly kind: 'unavailable' }>;

export class TurnedAway extends Error {
  public readonly turned: Turned;

  public constructor(operationId: string, turned: Turned) {
    super(`the daemon turned ${operationId} away before it ran`);
    this.name = 'TurnedAway';
    this.turned = turned;
  }
}

export interface CheckedAnswer<Contract extends AnyContract> {
  readonly kind: 'succeeded' | 'refused';
  readonly answer: Answered<Contract>;
}

const unaccepted = (operationId: string, fault: AnswerFault): unknown => {
  switch (fault.kind) {
    case 'lost':
      return fault.cause;
    case 'withheld':
      return new UnacceptedAnswer({
        operationId,
        code: fault.rejection.code,
        origin: 'daemon',
        ...(fault.rejection.kind === 'disclosure-failure'
          ? {
              explanation: `The daemon withheld its answer. See why with: ${posixCommand(['stendar', 'diagnostics', 'show', fault.rejection.diagnosticReference])}.`,
            }
          : {}),
      });
    case 'versions-differ':
    case 'operation-unknown-to-client':
      return new UnacceptedAnswer({
        operationId,
        code: 'VERSIONS_DIFFER',
        origin: 'client',
        explanation: mismatchOf(operationId, fault),
      });
    case 'answers-another-request':
    case 'answers-something-else':
    case 'breaks-contract':
      return new UnacceptedAnswer({
        operationId,
        code: 'MALFORMED_RESPONSE',
        origin: 'client',
        cause: 'cause' in fault ? fault.cause : undefined,
      });
  }
};

type Unanswered<Contract extends AnyContract> = Exclude<
  ReadResult<Contract> | ChangeResult<Contract>,
  CheckedAnswer<Contract>
>;

const failureOf = <Contract extends AnyContract>(result: Unanswered<Contract>): unknown => {
  const { operationId } = result;
  switch (result.kind) {
    case 'rejected':
    case 'unavailable':
      return new TurnedAway(operationId, result);
    case 'denied':
      return result.refusal;
    case 'not-sent':
      switch (result.because.kind) {
        case 'lookup-failed':
          return new LookupFailed(result.because.cause);
        case 'versions-differ':
          return unaccepted(operationId, result.because);
        case 'transport':
        case 'preparation-failed':
          return result.because.cause;
        default:
          return result.because satisfies never;
      }
    case 'unreadable':
      return unaccepted(operationId, result.fault);
    case 'outcome-unknown': {
      const answer = unaccepted(operationId, result.fault);
      return answer instanceof TerminationReceived ? answer : unconfirmedChange(result, answer);
    }
  }
};

const answered = <Contract extends AnyContract>(
  settle: () => Promise<ReadResult<Contract> | ChangeResult<Contract>>,
): Effect.Effect<CheckedAnswer<Contract>, unknown> =>
  Effect.tryPromise({ try: settle, catch: (cause) => cause }).pipe(
    Effect.flatMap((result) =>
      result.kind === 'succeeded' || result.kind === 'refused'
        ? Effect.succeed({ kind: result.kind, answer: result.answer })
        : Effect.fail(failureOf(result)),
    ),
  );

export const readAnswer = <Contract extends ReadContract>(
  { client }: CheckedConnection,
  operation: ClientOperation<Contract>,
  asked: Asked<Contract>,
): Effect.Effect<CheckedAnswer<Contract>, unknown> => answered(() => client.read(operation, asked));

export const changeAnswer = <Contract extends ChangeContract>(
  { client }: CheckedConnection,
  operation: ClientOperation<Contract>,
  asked: Asked<Contract>,
): Effect.Effect<CheckedAnswer<Contract>, unknown> =>
  answered(() => client.change(operation, asked));
