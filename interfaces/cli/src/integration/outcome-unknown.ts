import {
  ClientProtocolError,
  ClientProtocolTransportUncertain,
  classifyClientProtocolFailure,
  type ClientProtocolErrorOrigin,
  type ProtocolErrorCode,
} from '@stendar/client-protocol';
import { challengeLifetimeMilliseconds } from '@stendar/control/identity/sessions/assembly';
import { TerminationReceived, type ChangeState } from '@stendar/control/resources/termination';

export type OutcomeUnknownCode =
  | ProtocolErrorCode
  | 'CONNECTION_LOST'
  | 'ANSWER_LOST'
  | 'STOPPED_AFTER_ANSWER';

class StoppedAfterAnswer extends Error {
  public constructor(operationId: string) {
    super(`the command stopped after the answer to ${operationId}, before it finished`);
    this.name = 'StoppedAfterAnswer';
  }
}

const answerCode = (answer: unknown): OutcomeUnknownCode => {
  if (answer instanceof ClientProtocolError || answer instanceof InvocationOutcomeUnknown) {
    return answer.code;
  }
  if (answer instanceof StoppedAfterAnswer) return 'STOPPED_AFTER_ANSWER';
  return answer instanceof ClientProtocolTransportUncertain ? 'CONNECTION_LOST' : 'ANSWER_LOST';
};

const answerOrigin = (answer: unknown): ClientProtocolErrorOrigin =>
  answer instanceof ClientProtocolError || answer instanceof InvocationOutcomeUnknown
    ? answer.origin
    : 'client';

export class InvocationOutcomeUnknown extends Error {
  public readonly code: OutcomeUnknownCode;
  public readonly origin: ClientProtocolErrorOrigin;
  public readonly operationId: string;
  public readonly idempotencyKey: string | undefined;
  public readonly recoverable: boolean;
  public readonly createdRequestId: string | undefined;
  public readonly credentialRequestId: string | undefined;

  public constructor(input: {
    readonly answer: unknown;
    readonly operationId: string;
    readonly idempotencyKey: string | undefined;
    readonly recoverable: boolean;
    readonly createdRequestId?: string;
    readonly credentialRequestId?: string;
  }) {
    super(
      input.answer instanceof Error
        ? input.answer.message
        : `the answer to ${input.operationId} was lost`,
      { cause: input.answer },
    );
    this.name = 'InvocationOutcomeUnknown';
    this.code = answerCode(input.answer);
    this.origin = answerOrigin(input.answer);
    this.operationId = input.operationId;
    this.idempotencyKey = input.idempotencyKey;
    this.recoverable = input.recoverable;
    this.createdRequestId = input.createdRequestId;
    this.credentialRequestId = input.credentialRequestId;
  }

  public withCreatedRequest(requestId: string): InvocationOutcomeUnknown {
    return this.with({ createdRequestId: requestId });
  }

  public withCredentialRequest(requestId: string): InvocationOutcomeUnknown {
    return this.with({ credentialRequestId: requestId });
  }

  private with(known: {
    readonly createdRequestId?: string;
    readonly credentialRequestId?: string;
  }): InvocationOutcomeUnknown {
    const createdRequestId = known.createdRequestId ?? this.createdRequestId;
    const credentialRequestId = known.credentialRequestId ?? this.credentialRequestId;
    return new InvocationOutcomeUnknown({
      answer: this,
      operationId: this.operationId,
      idempotencyKey: this.idempotencyKey,
      recoverable: this.recoverable,
      ...(createdRequestId === undefined ? {} : { createdRequestId }),
      ...(credentialRequestId === undefined ? {} : { credentialRequestId }),
    });
  }
}

export const outcomeUnknownAfter = (
  cause: unknown,
  operation: {
    readonly operationId: string;
    readonly idempotencyKey?: string;
    readonly recoverable?: boolean;
  },
): InvocationOutcomeUnknown | undefined => {
  if (cause instanceof InvocationOutcomeUnknown) return cause;
  if (cause instanceof TerminationReceived) return undefined;
  if (classifyClientProtocolFailure(cause) !== 'uncertain') return undefined;
  return new InvocationOutcomeUnknown({
    answer: cause,
    operationId: operation.operationId,
    idempotencyKey: operation.idempotencyKey,
    recoverable: operation.recoverable ?? false,
  });
};

export const abandonedOutcome = (
  operation: Parameters<typeof outcomeUnknownAfter>[1],
  state: ChangeState,
): InvocationOutcomeUnknown =>
  new InvocationOutcomeUnknown({
    answer: state === 'answered' ? new StoppedAfterAnswer(operation.operationId) : undefined,
    operationId: operation.operationId,
    idempotencyKey: operation.idempotencyKey,
    recoverable: operation.recoverable ?? false,
  });

export const outcomeUnknownAfterAttempts = (
  failures: readonly unknown[],
  operation: Parameters<typeof outcomeUnknownAfter>[1],
): InvocationOutcomeUnknown | undefined => {
  const unknowns = failures.flatMap((failure) => {
    const unknown = outcomeUnknownAfter(failure, operation);
    return unknown === undefined ? [] : [unknown];
  });
  return unknowns.find((unknown) => unknown.code !== 'CONNECTION_LOST') ?? unknowns[0];
};

export const checkWith = (command: string): string =>
  `Check whether it took effect with: ${command}. Run the command again only if it did not.`;

export const challengeLifetimeText = `${String(challengeLifetimeMilliseconds / 60_000)} minutes`;

export const createdRequestCheck = (requestId: string): string =>
  `This command created request ${requestId}. Do not run the command again: that creates a second request, and accepting both makes the change twice. The change can still complete for up to ${challengeLifetimeText}, while the decision challenge for this request lives. Check the request with: stendar requests show ${requestId}. If it is still pending, accept it with: stendar requests decide ${requestId} --accept. A request is accepted at most once.`;

export const credentialReceiptSteps = (requestId: string): string =>
  `Read the exact ID of that credential with: stendar requests receipt ${requestId}. If it says issued, revoke that credential with: stendar credential revoke <credential-id>. While it says pending, revoke nothing.`;

export const credentialReceiptCheck = (requestId: string): string =>
  `If request ${requestId} issued a credential, this command did not print its secret, and that secret cannot be shown again. ${credentialReceiptSteps(requestId)}`;

export const outcomeUnknownResult = (
  unknown: InvocationOutcomeUnknown,
  known: { readonly requestId?: string; readonly attemptId?: string } = {},
): Readonly<Record<string, unknown>> => {
  const requestId = unknown.createdRequestId ?? known.requestId;
  return {
    kind: 'outcome-unknown',
    code: unknown.code,
    operationId: unknown.operationId,
    idempotencyKey: unknown.idempotencyKey ?? null,
    ...(requestId === undefined ? {} : { requestId }),
    ...(known.attemptId === undefined ? {} : { attemptId: known.attemptId }),
  };
};

const lostAnswerLead = (
  unknown: Pick<InvocationOutcomeUnknown, 'code' | 'origin' | 'operationId'>,
): string => {
  switch (unknown.code) {
    case 'CONNECTION_LOST':
      return `The connection to the daemon was lost after Stendar sent ${unknown.operationId}`;
    case 'ANSWER_LOST':
      return `Stendar did not get an answer to ${unknown.operationId}`;
    case 'STOPPED_AFTER_ANSWER':
      return `Stendar stopped after the daemon answered ${unknown.operationId}, before the command finished`;
    case 'AUTHENTICATION_REJECTED':
    case 'AUTHENTICATION_REQUIRED':
    case 'INSTALLATION_IDENTITY_MISMATCH':
    case 'INSTALLATION_TRUST_UNAVAILABLE':
    case 'MALFORMED_FRAME':
    case 'MALFORMED_RESPONSE':
    case 'RATE_LIMITED':
    case 'REQUEST_BODY_TOO_LARGE':
    case 'REQUEST_TIMEOUT':
    case 'UNSAFE_PROTOCOL_DOWNGRADE':
    case 'UNSUPPORTED_PROTOCOL_MAJOR':
    default:
      return unknown.origin === 'daemon'
        ? `The daemon answered ${unknown.code} after it may have started ${unknown.operationId}`
        : `Stendar did not get a valid answer to ${unknown.operationId}`;
  }
};

export const outcomeUnknownStatement = (
  unknown: Pick<
    InvocationOutcomeUnknown,
    'code' | 'origin' | 'operationId' | 'idempotencyKey' | 'recoverable'
  >,
  told: {
    readonly check: string;
    readonly recoverLogin?: '--login' | 'credential';
    readonly requestId?: string;
  },
): string => {
  const { check, recoverLogin = '--login', requestId } = told;
  const recover = [
    'stendar operation-recover',
    unknown.operationId,
    unknown.idempotencyKey ?? '',
    ...(recoverLogin === '--login' ? ['--login'] : []),
  ].join(' ');
  const next =
    unknown.recoverable && unknown.idempotencyKey !== undefined
      ? `Check it with: ${recover}. Run the command again only if it did not take effect.`
      : check;
  const lost = lostAnswerLead(unknown);
  const consequence =
    unknown.code === 'STOPPED_AFTER_ANSWER'
      ? 'the change may have taken effect'
      : 'the change may still complete';
  const statement = `${lost}, so ${consequence}. ${next}`;
  return requestId === undefined || statement.includes(requestId)
    ? statement
    : `${statement} This command acted on request ${requestId}.`;
};
