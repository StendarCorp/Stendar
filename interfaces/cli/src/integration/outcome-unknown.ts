import {
  ClientProtocolError,
  ClientProtocolTransportUncertain,
  classifyClientProtocolFailure,
  type ClientProtocolErrorOrigin,
} from '@stendar/client-protocol';
import { mismatchOf, type ChangeOutcome, type OutcomeUnknown } from '@stendar/operation-client';
import { posixCommand, posixWord, type CommandWords } from '@stendar/control/contracts/shell-words';
import { challengeLifetimeMilliseconds } from '@stendar/control/identity/sessions/assembly';
import { Cause, Effect } from 'effect';
import {
  beginStateChange,
  TerminationReceived,
  type ChangeState,
} from '@stendar/control/resources/termination';

class StoppedAfterAnswer extends Error {
  public constructor(operationId: string) {
    super(`the command stopped after the answer to ${operationId}, before it finished`);
    this.name = 'StoppedAfterAnswer';
  }
}

export class UnacceptedAnswer extends Error {
  public readonly operationId: string;
  public readonly code: string;
  public readonly origin: ClientProtocolErrorOrigin;
  public readonly explanation: string | undefined;

  public constructor(input: {
    readonly operationId: string;
    readonly code: string;
    readonly origin: ClientProtocolErrorOrigin;
    readonly explanation?: string | undefined;
    readonly cause?: unknown;
  }) {
    super(`the answer to ${input.operationId} was not accepted`, { cause: input.cause });
    this.name = 'UnacceptedAnswer';
    this.operationId = input.operationId;
    this.code = input.code;
    this.origin = input.origin;
    this.explanation = input.explanation;
  }
}

type DescribedAnswer = ClientProtocolError | UnacceptedAnswer | InvocationOutcomeUnknown;

const describesItself = (answer: unknown): answer is DescribedAnswer =>
  answer instanceof ClientProtocolError ||
  answer instanceof UnacceptedAnswer ||
  answer instanceof InvocationOutcomeUnknown;

const answerExplanation = (answer: unknown): string | undefined =>
  answer instanceof UnacceptedAnswer || answer instanceof InvocationOutcomeUnknown
    ? answer.explanation
    : undefined;

const answerCode = (answer: unknown): string => {
  if (describesItself(answer)) return answer.code;
  if (answer instanceof StoppedAfterAnswer) return 'STOPPED_AFTER_ANSWER';
  return answer instanceof ClientProtocolTransportUncertain ? 'CONNECTION_LOST' : 'ANSWER_LOST';
};

const answerOrigin = (answer: unknown): ClientProtocolErrorOrigin =>
  describesItself(answer) ? answer.origin : 'client';

export type LostCreate = 'control-change' | 'credential-request' | 'enrollment';

export type KnownChange =
  | { readonly kind: 'none' }
  | { readonly kind: 'lost-create'; readonly create: LostCreate }
  | { readonly kind: 'created-request'; readonly requestId: string }
  | { readonly kind: 'enrollment-request'; readonly requestId: string }
  | { readonly kind: 'issued-credential'; readonly credentialId: string };

const knownRequestId = (known: KnownChange): string | undefined =>
  known.kind === 'created-request' || known.kind === 'enrollment-request'
    ? known.requestId
    : undefined;

type MadeChange = Extract<
  KnownChange,
  { readonly kind: 'created-request' | 'enrollment-request' | 'issued-credential' }
>;

const madeChange = (known: KnownChange | undefined): MadeChange | undefined => {
  switch (known?.kind) {
    case 'created-request':
    case 'enrollment-request':
    case 'issued-credential':
      return known;
    case 'lost-create':
    case 'none':
    case undefined:
      return undefined;
    default:
      return known satisfies never;
  }
};

export interface KnownContext {
  readonly known?: KnownChange;
  readonly credentialRequestId?: string;
}

export interface KnownFacts {
  readonly known: KnownChange;
  readonly credentialRequestId: string | undefined;
  readonly answerLost: boolean;
}

const lostFacts = (unknown: InvocationOutcomeUnknown): KnownFacts => ({
  known: unknown.known,
  credentialRequestId: unknown.credentialRequestId,
  answerLost: true,
});

export class InvocationOutcomeUnknown extends Error {
  public readonly code: string;
  public readonly origin: ClientProtocolErrorOrigin;
  public readonly explanation: string | undefined;
  public readonly operationId: string;
  public readonly idempotencyKey: string | undefined;
  public readonly recoverable: boolean;
  readonly #known: KnownChange;
  public readonly credentialRequestId: string | undefined;

  public constructor(
    input: {
      readonly answer: unknown;
      readonly operationId: string;
      readonly idempotencyKey: string | undefined;
      readonly recoverable: boolean;
      readonly explanation?: string | undefined;
    } & KnownContext,
  ) {
    super(
      input.answer instanceof Error
        ? input.answer.message
        : `the answer to ${input.operationId} was lost`,
      { cause: input.answer },
    );
    this.name = 'InvocationOutcomeUnknown';
    this.code = answerCode(input.answer);
    this.origin = answerOrigin(input.answer);
    this.explanation = answerExplanation(input.answer) ?? input.explanation;
    this.operationId = input.operationId;
    this.idempotencyKey = input.idempotencyKey;
    this.recoverable = input.recoverable;
    this.#known = input.known ?? { kind: 'none' };
    this.credentialRequestId = input.credentialRequestId;
  }

  public get known(): KnownChange {
    return this.#known;
  }

  public get requestId(): string | undefined {
    return knownRequestId(this.#known);
  }
}

const withContext = (
  unknown: InvocationOutcomeUnknown,
  context: KnownContext,
): InvocationOutcomeUnknown => {
  const credentialRequestId = context.credentialRequestId ?? unknown.credentialRequestId;
  return new InvocationOutcomeUnknown({
    answer: unknown,
    operationId: unknown.operationId,
    idempotencyKey: unknown.idempotencyKey,
    recoverable: unknown.recoverable,
    known: context.known ?? unknown.known,
    ...(credentialRequestId === undefined ? {} : { credentialRequestId }),
  });
};

const lostAfterSending = (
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

export type ChangedOperation = Parameters<typeof lostAfterSending>[1];

export interface ChangeInFlight {
  readonly answered: () => void;
  readonly settled: (outcome: ChangeOutcome) => void;
  readonly lostAfter: (cause: unknown) => InvocationOutcomeUnknown | undefined;
}

export type StoppedChange = LostAnswerReport & { readonly unknown: InvocationOutcomeUnknown };

export const beginChange = (
  operation: ChangedOperation,
  onAbandoned: (stopped: StoppedChange) => void,
): ChangeInFlight => {
  const stopped = stoppedChange(operation);
  const sent = beginStateChange({
    abandoned: (state) => {
      onAbandoned(stopped(state));
    },
  });
  const record = changesThisCommand;
  let unchanged = false;
  const answered = () => {
    sent.answered();
    if (!unchanged) record.made += 1;
  };
  return {
    answered,
    settled: (outcome) => {
      unchanged = outcome !== 'succeeded' && outcome !== 'outcome-unknown';
      answered();
    },
    lostAfter: (cause) => {
      const unknown =
        cause instanceof LookupFailed || cause instanceof FailedAfterChange
          ? undefined
          : lostAfterSending(cause, operation);
      unchanged = unknown === undefined;
      return unknown;
    },
  };
};

let changesThisCommand = { made: 0 };

export const recordingChanges = async <A>(command: () => Promise<A>): Promise<A> => {
  const outer = changesThisCommand;
  changesThisCommand = { made: 0 };
  try {
    return await command();
  } finally {
    changesThisCommand = outer;
  }
};

export const changedEarlierInCommand = (): boolean => changesThisCommand.made > 0;

export const unfitAnswer = (
  operationId: string,
  identity: { readonly idempotencyKey: string; readonly callerRequestId: string },
): InvocationOutcomeUnknown =>
  new InvocationOutcomeUnknown({
    answer: new ClientProtocolError({
      status: 200,
      code: 'MALFORMED_RESPONSE',
      message: `the answer to ${operationId} did not match its contract`,
    }),
    operationId,
    idempotencyKey: identity.idempotencyKey,
    recoverable: false,
  });

export const lostAnswerOf = (cause: unknown): InvocationOutcomeUnknown | undefined =>
  cause instanceof InvocationOutcomeUnknown ? cause : undefined;

export const daemonRefusal = (cause: unknown): ClientProtocolError | undefined => {
  const failure = cause instanceof LookupFailed ? cause.failure : cause;
  return failure instanceof ClientProtocolError &&
    classifyClientProtocolFailure(failure) === 'refused'
    ? failure
    : undefined;
};

export const notSentByClient = (cause: unknown): cause is ClientProtocolError =>
  cause instanceof ClientProtocolError && classifyClientProtocolFailure(cause) === 'not-sent';

const abandonedOutcome = (
  operation: ChangedOperation,
  state: ChangeState,
): InvocationOutcomeUnknown =>
  new InvocationOutcomeUnknown({
    answer: state === 'answered' ? new StoppedAfterAnswer(operation.operationId) : undefined,
    operationId: operation.operationId,
    idempotencyKey: operation.idempotencyKey,
    recoverable: operation.recoverable ?? false,
  });

export interface LostAnswerReporting {
  readonly advise: (facts: KnownFacts) => LostAnswerAdvice;
  readonly requestId?: string | undefined;
}

export interface LostAnswerReport {
  readonly advice: LostAnswerAdvice;
  readonly requestId?: string;
}

interface CommandScope {
  readonly context?: KnownContext;
  readonly reporting?: LostAnswerReporting;
}

const commandScopes: CommandScope[] = [];

const within = <A, E, R>(
  scope: CommandScope,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      commandScopes.push(scope);
    }),
    () => effect,
    () =>
      Effect.sync(() => {
        commandScopes.splice(commandScopes.lastIndexOf(scope), 1);
      }),
  );

class FailedAfterChange extends Error {
  public readonly failure: unknown;
  public readonly made: LostAnswerReport;

  public constructor(input: { readonly failure: unknown; readonly made: LostAnswerReport }) {
    super(
      input.failure instanceof Error
        ? input.failure.message
        : 'the command failed after an earlier step changed state',
      { cause: input.failure },
    );
    this.name = 'FailedAfterChange';
    this.failure = input.failure;
    this.made = input.made;
  }
}

export const failedAfterChange = (
  cause: unknown,
): { readonly failure: unknown; readonly made: LostAnswerReport | undefined } =>
  cause instanceof FailedAfterChange
    ? { failure: cause.failure, made: cause.made }
    : { failure: cause, made: undefined };

export class LookupFailed extends Error {
  public readonly failure: unknown;

  public constructor(failure: unknown) {
    super(failure instanceof Error ? failure.message : 'the lookup before the request failed', {
      cause: failure,
    });
    this.name = 'LookupFailed';
    this.failure = failure;
  }
}

export const lookingUp = async <A>(lookup: () => Promise<A>): Promise<A> => {
  try {
    return await lookup();
  } catch (cause) {
    throw cause instanceof InvocationOutcomeUnknown || cause instanceof FailedAfterChange
      ? cause
      : new LookupFailed(cause);
  }
};

export const failedLookup = (
  cause: unknown,
): { readonly failure: unknown; readonly lookup: boolean } =>
  cause instanceof LookupFailed
    ? { failure: cause.failure, lookup: true }
    : { failure: cause, lookup: false };

export const lookupFailedStatement = ({
  changedEarlier,
}: {
  readonly changedEarlier: boolean;
}): string =>
  `Stendar could not look up this step before sending it, so the request was not sent, and ${changedEarlier ? 'this step changed nothing' : 'it changed nothing'}.`;

const failingAfter =
  (made: MadeChange) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, unknown, R> =>
    Effect.suspend(() => {
      const advised = reportFrom(commandScopes, {
        known: made,
        credentialRequestId: undefined,
        answerLost: false,
      });
      const requestId = knownRequestId(made) ?? advised.requestId;
      const report = { ...advised, ...(requestId === undefined ? {} : { requestId }) };
      return effect.pipe(
        Effect.catchCause((cause): Effect.Effect<never, unknown> => {
          if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause);
          const failure = Cause.squash(cause);
          return failure instanceof InvocationOutcomeUnknown || failure instanceof FailedAfterChange
            ? Effect.fail(failure)
            : Effect.fail(new FailedAfterChange({ failure, made: report }));
        }),
      );
    });

export const knowing =
  (context: KnownContext) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, unknown, R> => {
    const known = effect.pipe(
      Effect.mapError((cause) =>
        cause instanceof InvocationOutcomeUnknown ? withContext(cause, context) : cause,
      ),
    );
    const made = madeChange(context.known);
    return within({ context }, made === undefined ? known : failingAfter(made)(known));
  };

export const advising =
  (reporting: LostAnswerReporting) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    within({ reporting }, effect);

const reportFrom = (scopes: readonly CommandScope[], facts: KnownFacts): LostAnswerReport => {
  const reporting = scopes.findLast((scope) => scope.reporting !== undefined)?.reporting;
  if (reporting === undefined) return { advice: { kind: 'unnamed-state' } };
  return {
    advice: reporting.advise(facts),
    ...(reporting.requestId === undefined ? {} : { requestId: reporting.requestId }),
  };
};

export const lostAnswerReport = (unknown: InvocationOutcomeUnknown): LostAnswerReport =>
  reportFrom(commandScopes, lostFacts(unknown));

export const reportingLostAnswers =
  <B>(
    reporting: LostAnswerReporting,
    report: (unknown: InvocationOutcomeUnknown, lost: LostAnswerReport) => B,
  ) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A | B, E, R> =>
    advising(reporting)(
      effect.pipe(
        Effect.catch((cause) =>
          cause instanceof InvocationOutcomeUnknown
            ? Effect.sync(() => report(cause, lostAnswerReport(cause)))
            : Effect.fail(cause),
        ),
      ),
    );

export const unconfirmedChange = (
  change: OutcomeUnknown,
  answer: unknown,
): InvocationOutcomeUnknown => {
  const { operationId, idempotencyKey, recoverable } = change;
  const explanation = mismatchOf(operationId, change);
  return new InvocationOutcomeUnknown({
    answer,
    operationId,
    idempotencyKey,
    recoverable,
    explanation,
  });
};

const stoppedChange = (operation: ChangedOperation): ((state: ChangeState) => StoppedChange) => {
  const scopes = [...commandScopes];
  return (state) => {
    const learnedSince =
      state === 'answered' ? commandScopes.filter((scope) => !scopes.includes(scope)) : [];
    const unknown = [...learnedSince, ...scopes]
      .toReversed()
      .reduce(
        (known, scope) => (scope.context === undefined ? known : withContext(known, scope.context)),
        abandonedOutcome(operation, state),
      );
    return { unknown, ...reportFrom(scopes, lostFacts(unknown)) };
  };
};

const challengeLifetimeText = `${String(challengeLifetimeMilliseconds / 60_000)} minutes`;

type RepeatedByDesign =
  | 'recovery-codes-replace'
  | 'audit-export'
  | 'emergency-revoke-authority'
  | 'emergency-self-stop';

type AgentCredentialStage =
  | { readonly kind: 'lost-create' }
  | { readonly kind: 'created'; readonly requestId: string }
  | { readonly kind: 'failed-after-create'; readonly requestId: string }
  | { readonly kind: 'accepting'; readonly requestId: string };

export type LostAnswerAdvice =
  | { readonly kind: 'check-state'; readonly check: string }
  | { readonly kind: 'emergency-stop'; readonly route: StopRoute }
  | { readonly kind: 'lost-request'; readonly issuesCredential: boolean }
  | { readonly kind: 'lost-action' }
  | { readonly kind: 'lost-enrollment' }
  | { readonly kind: 'created-request'; readonly requestId: string; readonly accepting: boolean }
  | {
      readonly kind: 'enrollment-request';
      readonly requestId: string;
      readonly createdHere: boolean;
    }
  | { readonly kind: 'stored-plan' }
  | { readonly kind: 'raw-operation'; readonly operationId: string }
  | { readonly kind: 'unnamed-state' }
  | { readonly kind: 'revoke-if-listed'; readonly credentialId: string }
  | { readonly kind: 'association-offer'; readonly credentialId: string }
  | { readonly kind: 'issued-credential'; readonly credentialId: string }
  | {
      readonly kind: 'agent-credential';
      readonly rerun: string;
      readonly stage: AgentCredentialStage;
    }
  | { readonly kind: 'repeat'; readonly command: RepeatedByDesign }
  | { readonly kind: 'pinned-recovery-code-set'; readonly setId: string; readonly version: number }
  | { readonly kind: 'setup'; readonly setup: string; readonly recoveryCodesCreated: boolean }
  | {
      readonly kind: 'recovery-attempt';
      readonly human: string;
      readonly attemptId: string;
      readonly keptKey: boolean;
    };

export const checkState = (words: CommandWords): LostAnswerAdvice => ({
  kind: 'check-state',
  check: posixCommand(words),
});

const notShownYet = (record: string, attempt: string): string =>
  `A list without the ${record} does not show that it failed, because Stendar cannot yet show that a lost ${attempt} never arrived.`;

export type StopRoute = 'command' | 'invoke';

export const stopListCheck = {
  command: 'stendar emergency list',
  invoke:
    'stendar query authority.emergency.list --contract-version <version> --contract-digest <contract-digest>, with the values that stendar describe authority.emergency.list prints, or log in with stendar emergency list',
} as const satisfies Record<StopRoute, string>;

const stopAgainWhenMissing = {
  command: 'If the stop is not listed, send the stop again.',
  invoke:
    'If the scopeKey of the stop is not listed, send the stop again with the same idempotency key.',
} as const satisfies Record<StopRoute, string>;

export const uncertainStopStatement = (route: StopRoute): string =>
  `Stendar does not know whether it recorded this stop, so it may be in force. Check with ${stopListCheck[route]}. If that fails too, run stendar daemon stop, then stendar daemon start, and check again. ${stopAgainWhenMissing[route]} Approved work can start before that.`;

const createdRequestCheck = (input: {
  readonly requestId: string;
  readonly accepting: boolean;
}): string =>
  `This command created request ${input.requestId}. Do not run the command again: that creates a second request, and accepting both makes the change twice.${input.accepting ? ` The change can still complete for up to ${challengeLifetimeText}, while the decision challenge for this request lives.` : ''} Check the request with: stendar requests show ${posixWord(input.requestId)}. If it is still pending, accept it with: stendar requests decide ${posixWord(input.requestId)} --accept. A request is accepted at most once.`;

const credentialReceiptSteps = (requestId: string): string =>
  `Read the exact ID of that credential with: stendar requests receipt ${posixWord(requestId)}. If it says issued, revoke that credential with: stendar credential revoke <credential-id>. While it says pending, revoke nothing.`;

const credentialReceiptCheck = (requestId: string): string =>
  `If request ${requestId} issued a credential, this command did not print its secret, and that secret cannot be shown again. ${credentialReceiptSteps(requestId)}`;

const repeatedByDesignSteps = {
  'recovery-codes-replace':
    'A set that this replace stored cannot be shown again, so run stendar recovery-codes replace again to get a set you have seen.',
  'audit-export':
    'Run stendar audit export again. Another export writes another file and changes no authority.',
  'emergency-revoke-authority':
    'Run the same stendar emergency revoke-authority command again. Once the grant is revoked, running it again changes nothing and answers none_active.',
  'emergency-self-stop':
    'Run the same stendar emergency self-stop command again, because stendar emergency list does not show this setting to a human. Running it again asks only for the same setting.',
} as const satisfies Record<RepeatedByDesign, string>;

const createdCredentialRequestSteps = (input: {
  readonly requestId: string;
  readonly rerun: string;
  readonly stillCompleting: boolean;
}): string =>
  `No file was written. This command created request ${input.requestId}${input.stillCompleting ? `, and the change can still complete for up to ${challengeLifetimeText}, while the decision challenge for this request lives` : ''}. Do not run ${input.rerun} again yet: a second request would issue a second agent credential. Check the request with: stendar requests show ${posixWord(input.requestId)}. If it is still pending, reject it with: stendar requests decide ${posixWord(input.requestId)} --reject. If it was accepted, it issued an agent credential whose secret this command did not write. ${credentialReceiptSteps(input.requestId)} Once the request shows rejected or expired, or that credential is revoked, it leaves no agent credential behind.`;

const agentCredentialSteps = (
  advice: Extract<LostAnswerAdvice, { readonly kind: 'agent-credential' }>,
): string => {
  const { rerun, stage } = advice;
  switch (stage.kind) {
    case 'lost-create':
      return `No file was written, and this command sent no accept, so no credential was issued. It may have created a request that does not show yet. Check with: stendar requests list. If it shows a pending request to issue a credential that this command created just now, reject it with: stendar requests decide <request-id> --reject. Do not run ${rerun} again while this one may still complete: a second request would issue a second agent credential. ${notShownYet('request', 'request')}`;
    case 'created':
      return `No file was written. This command created request ${stage.requestId} and sent no accept, so no credential was issued. Do not run ${rerun} again yet: a second request would issue a second agent credential. Check the request with: stendar requests show ${posixWord(stage.requestId)}. If it is still pending, reject it with: stendar requests decide ${posixWord(stage.requestId)} --reject. Once it shows rejected or expired, it can no longer issue a credential.`;
    case 'failed-after-create':
      return createdCredentialRequestSteps({
        requestId: stage.requestId,
        rerun,
        stillCompleting: false,
      });
    case 'accepting':
      return createdCredentialRequestSteps({
        requestId: stage.requestId,
        rerun,
        stillCompleting: true,
      });
    default:
      return stage satisfies never;
  }
};

export const recoveryCodesInLostAnswer =
  'the recovery codes it created were in the lost answer, so replace them with: stendar recovery-codes replace.';

const sameRecoveryCode =
  'run the same stendar recover command with the same recovery code: a recovery code is used up by the first recovery, so it cannot recover twice.';

const adviceSteps = (advice: LostAnswerAdvice): string => {
  switch (advice.kind) {
    case 'check-state':
      return `Check whether it took effect with: ${advice.check}.`;
    case 'emergency-stop':
      return uncertainStopStatement(advice.route);
    case 'lost-request':
      return `${advice.issuesCredential ? 'This command sent no accept, so it issued no credential. ' : ''}It may have created a request that does not show yet. Check with: stendar requests list. If it shows a pending request for this change, accept or reject that request with: stendar requests decide <request-id> --accept or --reject, and accept only one request for the same change. Do not run the command again while this one may still complete: that creates a second request, and accepting both makes the change twice. ${notShownYet('request', 'request')}`;
    case 'lost-action':
      return `It may have created an action that does not show yet. Check with: stendar actions list. A plan makes at most one action, so this proposal cannot place a second order for the same plan. Do not store a new plan for the same trade while this proposal may still complete: proposing that plan would be a second order. ${notShownYet('action', 'proposal')}`;
    case 'lost-enrollment':
      return `It may have created an enrollment request that does not show yet. Check with: stendar connections requests. If it shows a pending request that this command created just now, finish it with: stendar connections fulfill <request-id>. Do not run stendar connections add coinbase again while this one may still complete: that creates a second enrollment request. A request is fulfilled at most once. ${notShownYet('request', 'request')}`;
    case 'created-request':
      return createdRequestCheck(advice);
    case 'enrollment-request':
      return `${advice.createdHere ? `This command created enrollment request ${advice.requestId}. Do not run stendar connections add coinbase again: that creates a second enrollment request. ` : ''}Check the request with: stendar connections requests. If request ${advice.requestId} still waits for its key, finish it with: stendar connections fulfill ${posixWord(advice.requestId)}. A request is fulfilled at most once.`;
    case 'stored-plan':
      return 'The daemon may have stored a plan. A stored plan stays inert and moves no money, and no command lists stored plans. Running stendar exchange plan again stores another plan, so propose only a plan ID and digest that a command printed, with: stendar exchange propose <plan-id> --digest <plan-digest>.';
    case 'raw-operation':
      return `Do not invoke ${advice.operationId} again to find out: if it took effect, a second invoke can make the change twice. Read the state that ${advice.operationId} changes, for example with an operation that stendar capabilities lists.`;
    case 'unnamed-state':
      return 'Check the state this command changes with the list or show command that stendar --help names for it. Do not run the command again while this one may still complete: if it took effect, a second run can make the change twice.';
    case 'revoke-if-listed':
      return `If stendar credential list still lists ${advice.credentialId}, revoke it with: stendar credential revoke ${posixWord(advice.credentialId)}.`;
    case 'association-offer':
      return `It may have made an offer that still waits, or one that the agent has already accepted, so check both. An offer that still waits shows in: stendar owner associations offers list --credential ${posixWord(advice.credentialId)}. End it with: stendar owner associations offers withdraw --offer <offer-id>. An accepted offer shows as an unrestricted association with credentialId ${advice.credentialId} in: stendar owner associations list. End it with: stendar owner associations revoke --association <association-id>. ${notShownYet('offer', 'offer')}`;
    case 'issued-credential':
      return `This command was issued credential ${advice.credentialId}, and it may have stopped before it delivered that credential's secret, which cannot be shown again. If the secret is not where this command delivers it, revoke the credential with: stendar credential revoke ${posixWord(advice.credentialId)}.`;
    case 'agent-credential':
      return agentCredentialSteps(advice);
    case 'repeat':
      return repeatedByDesignSteps[advice.command];
    case 'pinned-recovery-code-set':
      return `This command asked to invalidate recovery-code set ${advice.setId} at version ${String(advice.version)}. Check it with: stendar recovery-codes show. If that shows set ${advice.setId}, invalidate it with: stendar recovery-codes invalidate --set ${posixWord(advice.setId)}, which acts only on that set. If it shows no set or another set, set ${advice.setId} is already invalid. Do not run stendar recovery-codes invalidate without --set to find out: it invalidates whichever set is active when it runs, so after a replace it invalidates the new set.`;
    case 'setup':
      return [
        `Run ${advice.setup} again to see whether it completed: when it did, setup answers Already initialized and enrolls no second human.`,
        ...(advice.recoveryCodesCreated
          ? [`If this enrollment completed, ${recoveryCodesInLostAnswer}`]
          : []),
      ].join(' ');
    case 'recovery-attempt':
      return advice.keptKey
        ? `Check it with: stendar recover --receipt --human ${posixWord(advice.human)} --attempt ${posixWord(advice.attemptId)} --client-key-fd <fd>, giving it the client key this command used. If the receipt shows no recovery, ${sameRecoveryCode}`
        : `This command kept no copy of its client key, so stendar recover --receipt cannot read this attempt. Check whether the replacement login passphrase logs in, for example with: stendar credential list. If it does not, ${sameRecoveryCode}`;
    default:
      return advice satisfies never;
  }
};

export const outcomeUnknownResult = (
  unknown: InvocationOutcomeUnknown,
  known: { readonly requestId?: string; readonly attemptId?: string } = {},
): Readonly<Record<string, unknown>> => {
  const requestId = unknown.requestId ?? known.requestId;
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
    | 'code'
    | 'origin'
    | 'explanation'
    | 'operationId'
    | 'idempotencyKey'
    | 'recoverable'
    | 'credentialRequestId'
  >,
  told: {
    readonly advice: LostAnswerAdvice;
    readonly recoverLogin?: '--login' | 'credential';
    readonly requestId?: string;
  },
): string => {
  const { advice, recoverLogin = '--login', requestId } = told;
  const recover = posixCommand([
    'stendar',
    'operation-recover',
    unknown.operationId,
    ...(unknown.idempotencyKey === undefined ? [] : [unknown.idempotencyKey]),
    ...(recoverLogin === '--login' ? ['--login'] : []),
  ]);
  const receipt =
    unknown.credentialRequestId === undefined || advice.kind === 'agent-credential'
      ? []
      : [credentialReceiptCheck(unknown.credentialRequestId)];
  const record =
    unknown.recoverable && unknown.idempotencyKey !== undefined
      ? [
          `Stendar also keeps a record of this change under its idempotency key: read it with: ${recover}. An answer of record-unknown does not show that it failed.`,
        ]
      : [];
  const lost = lostAnswerLead(unknown);
  const consequence =
    unknown.code === 'STOPPED_AFTER_ANSWER'
      ? 'the change may have taken effect'
      : 'the change may still complete';
  const statement = [
    `${lost}, so ${consequence}.`,
    ...(unknown.explanation === undefined ? [] : [unknown.explanation]),
    adviceSteps(advice),
    ...receipt,
    ...record,
  ].join(' ');
  return requestId === undefined || statement.includes(requestId)
    ? statement
    : `${statement} This command acted on request ${requestId}.`;
};

export const failedAfterChangeStatement = ({ advice, requestId }: LostAnswerReport): string => {
  const statement = `An earlier step of this command changed state, and that change stays in place. ${adviceSteps(advice)}`;
  return requestId === undefined || statement.includes(requestId)
    ? statement
    : `${statement} This command acted on request ${requestId}.`;
};
