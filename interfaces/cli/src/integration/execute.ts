import { createHash, randomBytes } from 'node:crypto';
import type { Writable } from 'node:stream';
import {
  ClientProtocolCredentialSchema,
  ClientProtocolError,
  ClientProtocolTransportNotSent,
  ClientProtocolTransportUncertain,
  InvocationRequestSchema,
  matchStateChange,
  QueryRequestSchema,
  RecoveryRequestSchema,
  settleStateChange,
  type StateChange,
  type StateChangeSettlement,
  WaitRequestSchema,
  type CeremonyRequest,
  type ClientProtocolCredential,
  type InvocationRequest,
  type QueryRequest,
  type InvocationResult,
  type RecoveryRequest,
  type WaitRequest,
} from '@stendar/client-protocol';
import { createInstallationClient } from '@stendar/client-wire';
import type { SpawnDaemon, SpawnLockedDaemon } from './daemon-launch.js';
import type { SystemHost } from './system-install.js';
import { readValidatedStoredHumanId } from './enrolled-human.js';
import {
  encodePassphrase,
  AUTHENTICATION_BEGIN_METHOD,
  AUTHENTICATION_COMPLETE_METHOD,
  ENROLLMENT_COMPLETE_METHOD,
} from '@stendar/control/identity';
import {
  DURABLE_RECORD_REFERENCE_ENVELOPE_REVISION,
  DisclosureFailureSchema,
  FIELD_ISSUE_ENVELOPE_REVISION,
  INVOCATION_REJECTED_ENVELOPE_REVISION,
  InvocationRejectedSchema,
  OPERATION_REFERENCE_ENVELOPE_REVISION,
  OperationIdSchema,
  RECORD_VERSION_ENVELOPE_REVISION,
  TRACE_CORRELATION_ENVELOPE_REVISION,
} from '@stendar/control/contracts/domain-envelopes';
import {
  authenticationChallengeSigningBytes,
  challengeId,
  sessionId,
} from '@stendar/control/identity/sessions/assembly';
import {
  unreadableProfileRecordText,
  type ClockUncertaintyReport,
  type RecordedInstallationProfile,
  type TrustedTimeUncertainty,
  LIFECYCLE_STATUS_OPERATION,
} from '@stendar/control/lifecycle';
import {
  OperationLifecycleSchema,
  OperationStateEffectSchema,
  recoversByIdempotencyKey,
} from '@stendar/control/contracts';
import { posixWord } from '@stendar/control/contracts/shell-words';
import { emergencyStopContract } from '@stendar/control/authority/financial-operations';
import { defectOnRejection, runtimeInstanceId } from '@stendar/control/resources';
import { TerminationReceived } from '@stendar/control/resources/termination';
import { offersRecovery } from '@stendar/operation-client';
import { Cause, Effect } from 'effect';
import { locateInstallationEndpoint, type InstallationEndpoint } from './endpoints.js';
import type { HostFacts } from './host-platform.js';
import type { PageFileFetch } from './phone-page-check.js';
import type { ExpectedPhonePage, ReleaseSource } from './release-stamp.js';
import {
  loginPassphraseReadLimit,
  markerGate,
  readLoginPassphrase,
  readRuledCommandSecret,
  type OpenControllingTerminal,
} from './login-passphrase.js';
import { secretReadLimit, type SecretInputStream } from './secret-input.js';
import type { ResultOutput } from './result-view.js';
import { withProcessSessionKey, type ProcessSessionKey } from './session-key.js';
import { acquireOwnedHumanSession, humanSessionCredential } from './human-session.js';
import {
  InvocationOutcomeUnknown,
  beginChange,
  changedEarlierInCommand,
  failedAfterChange,
  failedAfterChangeStatement,
  failedLookup,
  lookingUp,
  lookupFailedStatement,
  notSentByClient,
  type ChangedOperation,
  outcomeUnknownResult,
  outcomeUnknownStatement,
  stopListCheck,
  type LostAnswerAdvice,
  type LostAnswerReport,
  uncertainStopStatement,
} from './outcome-unknown.js';
import { readStopAnswer } from './stop-answer.js';

export const integrationExitCodes = {
  success: 0,
  rejection: 2,
  protocolError: 3,
  connectionFailure: 4,
  doctorNeedsAction: 5,
  outcomeUnknown: 6,
} as const;

export const firstFailure = (...codes: readonly number[]): number =>
  codes.find((code) => code !== integrationExitCodes.success) ?? integrationExitCodes.success;

const protocolIdentifier = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,255}$/u;

export type IntegrationCommand =
  | { readonly kind: 'capabilities' }
  | { readonly kind: 'describe'; readonly operationId: string }
  | {
      readonly kind: 'invoke';
      readonly operationId: string;
      readonly inputText: string;
      readonly contractVersion: string;
      readonly inputDigest: string;
      readonly outputDigest: string;
      readonly contractDigest: string;
      readonly idempotencyKey: string | undefined;
    }
  | {
      readonly kind: 'query';
      readonly queryKind: string;
      readonly contractVersion: string;
      readonly contractDigest: string;
      readonly argumentsText: string | undefined;
    }
  | { readonly kind: 'recover'; readonly operationId: string; readonly idempotencyKey: string }
  | {
      readonly kind: 'wait';
      readonly recordRef: string;
      readonly after: string;
      readonly duration: string;
    }
  | {
      readonly kind: 'setup';
      readonly route: 'global' | 'decline' | undefined;
      readonly recoveryCodes: 'create' | 'decline' | undefined;
      readonly receipt: boolean;
      readonly attemptId: string | undefined;
      readonly unlockSecretFd: number | undefined;
      readonly system: boolean;
      readonly unlockSource: UnlockSource | undefined;
      readonly profile: RecordedInstallationProfile | undefined;
    }
  | { readonly kind: 'status'; readonly humanId: string | undefined };

export const unlockSources = ['unattended', 'passphrase'] as const;

export type UnlockSource = (typeof unlockSources)[number];

export interface PreparedCommand {
  readonly command: IntegrationCommand;
  readonly login: boolean;
  readonly secretFd: number | undefined;
  readonly requestId: string | undefined;
  readonly automation: boolean;
}

export interface IntegrationRuntime {
  readonly stdin: SecretInputStream;
  readonly stdout: ResultOutput;
  readonly stderr: Writable;
  readonly env: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
  readonly stdinIsTTY: boolean;
  readonly readFileDescriptor: (input: { readonly fd: number; readonly limit: number }) => Buffer;
  readonly setExitCode: (code: number) => void;
  readonly exitCode: () => number;
  readonly sessionKey?: ProcessSessionKey;
  readonly host?: HostFacts;
  readonly controllingTerminal?: OpenControllingTerminal;
  readonly nodeEngineRange?: string;
  readonly release?: ReleaseSource;
  readonly expectedPhonePage?: ExpectedPhonePage;
  readonly fetchPageFile?: PageFileFetch;
  readonly spawnSetupDaemon?: SpawnDaemon;
  readonly spawnRelockedDaemon?: SpawnLockedDaemon;
  readonly setupDaemonExitWaitMs?: number;
  readonly setupUnlockPassphrase?: () => Buffer;
  readonly systemHost?: SystemHost;
  readonly ceremony?: (
    endpoint: LocatedEndpoint,
    body: CeremonyRequest,
  ) => Promise<{ readonly method: string; readonly payload: unknown }>;
}

export type LocatedEndpoint = Extract<InstallationEndpoint, { kind: 'located' }>;

type Dispatch =
  | { readonly kind: 'capabilities' }
  | { readonly kind: 'describe'; readonly operationId: ReturnType<typeof OperationIdSchema.parse> }
  | { readonly kind: 'invoke'; readonly request: InvocationRequest }
  | { readonly kind: 'query'; readonly request: QueryRequest }
  | { readonly kind: 'recover'; readonly request: RecoveryRequest }
  | { readonly kind: 'wait'; readonly request: WaitRequest };

const trustInstruction =
  'Repair the installation trust record before retrying. Do not send a passphrase to this endpoint.';
const socketInstruction =
  'The runtime socket is unavailable. Do not send a passphrase to this endpoint.';

const notSentText: Readonly<
  Record<ClientProtocolTransportNotSent['reason'], (changed: string) => string>
> = {
  connect: (changed) => `${socketInstruction} The request was not sent, so ${changed}.`,
  tls: (changed) =>
    `The TLS connection to the daemon failed before the request was sent, so ${changed}. Do not send a passphrase to this endpoint.`,
  request_invalid: (changed) =>
    `Stendar could not encode the request, so it was not sent, and ${changed}.`,
};

interface ConnectionFailureReport {
  readonly code: string;
  readonly text: string;
}

const connectionFailureReport = (
  cause: unknown,
  { changedEarlier }: { readonly changedEarlier: boolean },
): ConnectionFailureReport | undefined => {
  if (cause instanceof ClientProtocolTransportNotSent) {
    return {
      code: cause.code ?? 'CONNECTION_FAILURE',
      text: notSentText[cause.reason](
        changedEarlier ? 'this step changed nothing' : 'it changed nothing',
      ),
    };
  }
  if (cause instanceof ClientProtocolTransportUncertain) {
    return {
      code: cause.code ?? 'CONNECTION_LOST',
      text: 'The connection to the daemon was lost before it answered.',
    };
  }
  if (notSentByClient(cause)) {
    return { code: cause.code, text: `${cause.message}\n${trustInstruction}` };
  }
  return undefined;
};

export interface FailureReading {
  readonly failure: unknown;
  readonly made: LostAnswerReport | undefined;
  readonly lookup: boolean;
  readonly connection: ConnectionFailureReport | undefined;
  readonly statements: readonly string[];
  readonly told: (prose: string) => string;
}

export const readFailure = (cause: unknown): FailureReading => {
  const { failure: afterChange, made } = failedAfterChange(cause);
  const { failure, lookup } = failedLookup(afterChange);
  const changedEarlier = made !== undefined || changedEarlierInCommand();
  const statements = [
    ...(lookup && !(failure instanceof ClientProtocolTransportNotSent)
      ? [lookupFailedStatement({ changedEarlier })]
      : []),
    ...(made === undefined ? [] : [failedAfterChangeStatement(made)]),
  ];
  return {
    failure,
    made,
    lookup,
    connection: connectionFailureReport(failure, { changedEarlier }),
    statements,
    told: (prose) => [prose, ...statements].join('\n'),
  };
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const writeLine = (stream: Writable, message: string): void => {
  stream.write(`${message}\n`);
};

const withoutSecret = (input: {
  readonly message: string;
  readonly secret: string | undefined;
}): string => {
  if (input.secret === undefined || input.secret.length === 0) return input.message;
  return input.message.includes(input.secret) ? '' : input.message;
};

export type NotPromise<T> = T extends PromiseLike<unknown> ? never : T;

const writeEnvelope = <T>(input: {
  readonly runtime: IntegrationRuntime;
  readonly requestId: string;
  readonly idempotencyKey?: string | undefined;
  readonly result: NotPromise<T>;
}): void => {
  const envelope: Record<string, unknown> = {
    requestId: input.requestId,
    result: input.result,
  };
  if (input.idempotencyKey !== undefined) envelope.idempotencyKey = input.idempotencyKey;
  input.runtime.stdout.write(`${JSON.stringify(envelope)}\n`);
};

export const generatedRequestId = (): string => `req_${randomBytes(16).toString('hex')}`;

export const reportCommandFailure = (
  runtime: IntegrationRuntime,
  exitCode: number,
  message: string,
  details?: {
    readonly requestId?: string;
    readonly idempotencyKey?: string | undefined;
    readonly failureCode?: string;
    readonly changedRequestId?: string | undefined;
  },
): number => {
  const requestId = details?.requestId ?? generatedRequestId();
  const failureCode =
    details?.failureCode ??
    (exitCode === integrationExitCodes.protocolError
      ? 'PROTOCOL_ERROR'
      : exitCode === integrationExitCodes.connectionFailure
        ? 'CONNECTION_FAILURE'
        : 'REJECTED');
  writeEnvelope({
    runtime,
    requestId,
    idempotencyKey: details?.idempotencyKey,
    result: {
      kind: 'command-failed',
      code: failureCode,
      message,
      ...(details?.changedRequestId === undefined ? {} : { requestId: details.changedRequestId }),
    },
  });
  writeLine(runtime.stderr, message);
  runtime.setExitCode(exitCode);
  return exitCode;
};

const parseJson = (
  text: string,
): { readonly ok: true; readonly value: unknown } | { readonly ok: false } => {
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false };
  }
};

const positiveInteger = (text: string): number | undefined => {
  if (!/^[1-9][0-9]*$/u.test(text)) return undefined;
  const value = Number(text);
  return Number.isSafeInteger(value) ? value : undefined;
};

const durationMs = (text: string): number | undefined => {
  const match = /^(\d+)(ms|s)?$/u.exec(text);
  if (match === null) return undefined;
  const amount = Number(match[1]);
  if (!Number.isSafeInteger(amount)) return undefined;
  const scaled = match[2] === 's' ? amount * 1000 : amount;
  return Number.isSafeInteger(scaled) ? scaled : undefined;
};

const identifier = (text: string | undefined): text is string =>
  text !== undefined && protocolIdentifier.test(text);

const idempotencyKeyOf = (command: IntegrationCommand): string | undefined => {
  switch (command.kind) {
    case 'invoke':
    case 'recover':
      return command.idempotencyKey;
    case 'capabilities':
    case 'describe':
    case 'query':
    case 'wait':
    case 'setup':
    case 'status':
      return undefined;
  }
};

const methodFor = (command: IntegrationCommand): string => {
  switch (command.kind) {
    case 'capabilities':
      return 'client.capabilities.read';
    case 'describe':
      return 'client.operation.describe';
    case 'wait':
      return 'client.record.wait';
    case 'query':
      return command.queryKind;
    case 'invoke':
    case 'recover':
      return command.operationId;
    case 'setup':
      return ENROLLMENT_COMPLETE_METHOD;
    case 'status':
      return LIFECYCLE_STATUS_OPERATION;
  }
};

type ParsedText = { readonly kind: 'text'; readonly text: string } | { readonly kind: 'malformed' };

const parsedText = (value: unknown, parse: (text: string) => string): ParsedText => {
  if (typeof value !== 'string') return { kind: 'malformed' };
  try {
    return { kind: 'text', text: parse(value) };
  } catch {
    return { kind: 'malformed' };
  }
};

const parseChallenge = (
  payload: unknown,
  requestedHumanId: string | undefined,
):
  | {
      readonly challengeId: string;
      readonly challenge: Uint8Array;
      readonly humanId: string;
      readonly admissionEpoch: number;
      readonly runtimeInstanceId: string;
    }
  | undefined => {
  if (!isRecord(payload) || payload.kind !== 'challenge') return undefined;
  const parsedChallengeId = parsedText(payload.challengeId, challengeId);
  if (parsedChallengeId.kind === 'malformed') return undefined;
  if (typeof payload.challenge !== 'string' || !/^[A-Za-z0-9_-]+$/u.test(payload.challenge)) {
    return undefined;
  }
  const human =
    typeof payload.humanId === 'string' && payload.humanId.length > 0
      ? payload.humanId
      : requestedHumanId;
  if (human === undefined) return undefined;
  if (typeof payload.admissionEpoch !== 'number' || !Number.isSafeInteger(payload.admissionEpoch)) {
    return undefined;
  }
  const parsedRuntime = parsedText(payload.runtimeInstanceId, runtimeInstanceId);
  if (parsedRuntime.kind === 'malformed') return undefined;
  return {
    challengeId: parsedChallengeId.text,
    challenge: Uint8Array.from(Buffer.from(payload.challenge, 'base64url')),
    humanId: human,
    admissionEpoch: payload.admissionEpoch,
    runtimeInstanceId: parsedRuntime.text,
  };
};

const parseAuthenticated = (
  payload: unknown,
): { readonly sessionId: string; readonly runtimeInstanceId: string } | undefined => {
  if (!isRecord(payload) || payload.kind !== 'authenticated') return undefined;
  const session = isRecord(payload.session) ? payload.session : payload;
  const parsedSessionId = parsedText(session.sessionId, sessionId);
  const parsedRuntime = parsedText(session.runtimeInstanceId, runtimeInstanceId);
  if (parsedSessionId.kind === 'malformed' || parsedRuntime.kind === 'malformed') return undefined;
  return { sessionId: parsedSessionId.text, runtimeInstanceId: parsedRuntime.text };
};

export const openInstallationClient = (
  endpoint: LocatedEndpoint,
  credential?: ClientProtocolCredential,
) =>
  createInstallationClient({
    socketPath: endpoint.socketPath,
    trustRecordPath: endpoint.trustRecordPath,
    ...(credential === undefined ? {} : { credential }),
  });

const rejected = (message: string): { readonly ok: false; readonly message: string } => ({
  ok: false,
  message,
});

const interpret = (
  command: IntegrationCommand,
  requestId: string,
): { readonly ok: false; readonly message: string } | ({ readonly ok: true } & Dispatch) => {
  switch (command.kind) {
    case 'capabilities':
      return { ok: true, kind: 'capabilities' };
    case 'describe': {
      const operationId = OperationIdSchema.safeParse(command.operationId);
      return operationId.success
        ? { ok: true, kind: 'describe', operationId: operationId.data }
        : rejected('The operation identifier is invalid.');
    }
    case 'invoke': {
      const version = positiveInteger(command.contractVersion);
      const parsedInput = parseJson(command.inputText);
      if (version === undefined || !parsedInput.ok) {
        return rejected('The invocation arguments are invalid.');
      }
      const invocation: Record<string, unknown> = {
        operation: {
          revision: OPERATION_REFERENCE_ENVELOPE_REVISION,
          kind: 'operation-reference',
          operationId: command.operationId,
          contractVersion: version,
          inputDigest: command.inputDigest,
          outputDigest: command.outputDigest,
          contractDigest: command.contractDigest,
        },
        input: parsedInput.value,
        requestId,
      };
      if (command.idempotencyKey !== undefined) invocation.idempotencyKey = command.idempotencyKey;
      const parsed = InvocationRequestSchema.safeParse(invocation);
      return parsed.success
        ? { ok: true, kind: 'invoke', request: parsed.data }
        : rejected('The invocation arguments are invalid.');
    }
    case 'query': {
      const version = positiveInteger(command.contractVersion);
      const parsedArguments =
        command.argumentsText === undefined
          ? { ok: true as const, value: {} }
          : parseJson(command.argumentsText);
      if (version === undefined || !parsedArguments.ok) {
        return rejected('The query arguments are invalid.');
      }
      const parsed = QueryRequestSchema.safeParse({
        queryKind: command.queryKind,
        contractVersion: version,
        contractDigest: command.contractDigest,
        arguments: parsedArguments.value,
        requestId,
      });
      return parsed.success
        ? { ok: true, kind: 'query', request: parsed.data }
        : rejected('The query arguments are invalid.');
    }
    case 'recover': {
      const parsed = RecoveryRequestSchema.safeParse({
        operationId: command.operationId,
        idempotencyKey: command.idempotencyKey,
        requestId,
      });
      return parsed.success
        ? { ok: true, kind: 'recover', request: parsed.data }
        : rejected('The recovery arguments are invalid.');
    }
    case 'wait': {
      const separator = command.recordRef.indexOf(':');
      const after = positiveInteger(command.after);
      const duration = durationMs(command.duration);
      if (separator <= 0 || after === undefined || duration === undefined) {
        return rejected('The wait arguments are invalid.');
      }
      const recordType = command.recordRef.slice(0, separator);
      const recordId = command.recordRef.slice(separator + 1);
      if (!identifier(recordType) || !identifier(recordId)) {
        return rejected('The wait arguments are invalid.');
      }
      const parsed = WaitRequestSchema.safeParse({
        record: {
          revision: DURABLE_RECORD_REFERENCE_ENVELOPE_REVISION,
          kind: 'durable-record-reference',
          recordType,
          recordId,
        },
        lastObservedVersion: {
          revision: RECORD_VERSION_ENVELOPE_REVISION,
          kind: 'record-version',
          value: after,
        },
        durationMs: duration,
        requestId,
      });
      return parsed.success
        ? { ok: true, kind: 'wait', request: parsed.data }
        : rejected('The wait arguments are invalid.');
    }
    case 'setup':
    case 'status':
      return rejected('The command is not a generic protocol command.');
  }
};

interface Dispatched {
  readonly result: unknown;
  readonly report: ResultReport;
}

const answeredWith = (result: unknown): Dispatched => ({ result, report: reportOfResult(result) });

const invokedWith = (operationId: string, result: InvocationResult): Dispatched =>
  operationId === emergencyStopContract.operationId
    ? { result, report: reportOfStop(result) }
    : answeredWith(result);

const settleDispatch = (
  endpoint: LocatedEndpoint,
  credential: ClientProtocolCredential,
  command: Dispatch,
  settlement: StateChangeSettlement<InvocationOutcomeUnknown>,
): Promise<StateChange<Dispatched, InvocationOutcomeUnknown>> =>
  settleStateChange(async (): Promise<Dispatched> => {
    const client = openInstallationClient(endpoint, credential);
    switch (command.kind) {
      case 'capabilities':
        return answeredWith(await client.capabilities());
      case 'describe':
        return answeredWith(await client.describe(command.operationId));
      case 'invoke': {
        const { operationId } = command.request.operation;
        return invokedWith(operationId, await client.invoke(command.request));
      }
      case 'query':
        return answeredWith(await client.query(command.request));
      case 'recover':
        return answeredWith(await client.recover(command.request));
      case 'wait':
        return answeredWith(await client.wait(command.request));
    }
  }, settlement);

type HumanAuthenticationChallenge = NonNullable<ReturnType<typeof parseChallenge>>;

class DaemonClockUncertain extends Error {
  public readonly clock: ClockUncertaintyReport;

  public constructor(clock: ClockUncertaintyReport) {
    super(`daemon clock uncertain: ${clock.state}`);
    this.name = 'DaemonClockUncertain';
    this.clock = clock;
  }
}

const isTrustedTimeUncertainty = (value: unknown): value is TrustedTimeUncertainty =>
  value === 'stabilizing' || value === 'behind-last-trusted';

const clockUncertainRefusal = (payload: unknown): DaemonClockUncertain | undefined => {
  if (!isRecord(payload) || payload.kind !== 'rejected' || payload.reason !== 'clock-uncertain') {
    return undefined;
  }
  const clock = payload.clock;
  if (!isRecord(clock)) return undefined;
  const state = clock.state;
  if (!isTrustedTimeUncertainty(state)) return undefined;
  const retryAfterMilliseconds = clock.retryAfterMilliseconds;
  if (
    typeof retryAfterMilliseconds !== 'number' ||
    !Number.isSafeInteger(retryAfterMilliseconds) ||
    retryAfterMilliseconds < 0
  ) {
    return undefined;
  }
  return new DaemonClockUncertain({ state, retryAfterMilliseconds });
};

const authenticationFailure = (
  payload: unknown,
  otherwise: ClientProtocolError,
): DaemonClockUncertain | ClientProtocolError => clockUncertainRefusal(payload) ?? otherwise;

const clockUncertainMessage = (clock: ClockUncertaintyReport): string => {
  const seconds = Math.max(1, Math.ceil(clock.retryAfterMilliseconds / 1000));
  const retry = `Retry in ${String(seconds)} second${seconds === 1 ? '' : 's'}.`;
  return clock.state === 'stabilizing'
    ? `The daemon is still confirming its clock after it started, so it cannot authenticate yet. ${retry}`
    : `The system clock reads earlier than the last time the daemon trusted it, so it cannot authenticate. Check the system clock. ${retry}`;
};

export const beginHumanAuthentication = (input: {
  readonly endpoint: LocatedEndpoint;
  readonly key: ProcessSessionKey;
  readonly humanId?: string;
}): Effect.Effect<HumanAuthenticationChallenge, unknown> =>
  Effect.gen(function* () {
    const beginPayload = {
      clientPublicKey: Buffer.from(input.key.publicKey).toString('base64url'),
      ...(input.humanId === undefined ? {} : { humanId: input.humanId }),
    };
    const beginBody = {
      method: AUTHENTICATION_BEGIN_METHOD,
      payload: beginPayload,
    };
    const beginResult = yield* Effect.tryPromise({
      try: () => openInstallationClient(input.endpoint).ceremony(beginBody),
      catch: (cause) => cause,
    });
    const challenge = parseChallenge(beginResult.payload, input.humanId);
    if (challenge === undefined) {
      return yield* Effect.fail(
        authenticationFailure(
          beginResult.payload,
          new ClientProtocolError({
            status: 200,
            code: 'MALFORMED_RESPONSE',
            message: 'ceremony response did not match the authentication contract',
          }),
        ),
      );
    }
    return challenge;
  });

export const completeHumanAuthentication = (input: {
  readonly endpoint: LocatedEndpoint;
  readonly key: ProcessSessionKey;
  readonly passphrase: string;
  readonly challenge: HumanAuthenticationChallenge;
}): Effect.Effect<{ readonly sessionId: string; readonly runtimeInstanceId: string }, unknown> =>
  Effect.gen(function* () {
    const completePayload = {
      challengeId: input.challenge.challengeId,
      passphrase: input.passphrase,
      signature: Buffer.from(
        input.key.sign(
          authenticationChallengeSigningBytes({
            challengeId: input.challenge.challengeId,
            challenge: input.challenge.challenge,
            humanId: input.challenge.humanId,
            admissionEpoch: input.challenge.admissionEpoch,
            runtimeInstanceId: input.challenge.runtimeInstanceId,
          }),
        ),
      ).toString('base64url'),
    };
    const completeBody = {
      method: AUTHENTICATION_COMPLETE_METHOD,
      payload: completePayload,
    };
    const completeResult = yield* Effect.tryPromise({
      try: () => openInstallationClient(input.endpoint).ceremony(completeBody),
      catch: (cause) => cause,
    });
    const session = parseAuthenticated(completeResult.payload);
    if (session === undefined) {
      return yield* Effect.fail(
        authenticationFailure(
          completeResult.payload,
          new ClientProtocolError({
            status: 200,
            code: 'AUTHENTICATION_REJECTED',
            message: 'authentication was rejected',
          }),
        ),
      );
    }
    return session;
  });

interface ResultReport {
  readonly message: string;
  readonly exitCode: number;
}

const reportOfResult = (result: unknown): ResultReport => {
  const answer = isRecord(result) ? result : {};
  if (answer.kind === 'invocation-rejected') {
    const code = typeof answer.code === 'string' ? answer.code : 'REJECTED';
    return { message: `Rejected ${code}.`, exitCode: integrationExitCodes.rejection };
  }
  const disclosureFailure = DisclosureFailureSchema.safeParse(result);
  if (disclosureFailure.success) {
    return {
      message: `Disclosure failed. Run: stendar diagnostics show ${posixWord(disclosureFailure.data.diagnosticReference)}`,
      exitCode: integrationExitCodes.rejection,
    };
  }
  const kind = typeof answer.kind === 'string' ? answer.kind : 'result';
  return { message: `Accepted ${kind}.`, exitCode: integrationExitCodes.success };
};

const reportOfStop = (result: InvocationResult): ResultReport => {
  const answer = readStopAnswer(result);
  const refused = (message: string) => ({ message, exitCode: integrationExitCodes.rejection });
  switch (answer.kind) {
    case 'refused':
      return refused(`Rejected ${answer.code}. This call stopped nothing.`);
    case 'unclear': {
      const uncertain = uncertainStopStatement('invoke');
      return {
        message:
          answer.reply === null
            ? uncertain
            : `${reportOfResult(answer.reply).message}\n${uncertain}`,
        exitCode: integrationExitCodes.outcomeUnknown,
      };
    }
    case 'answered':
      switch (answer.stop.kind) {
        case 'stopped':
          return reportOfResult(result);
        case 'nothing_recorded':
          return refused(
            `Stendar could not record this stop, so this call stopped nothing. A stop that was already in force still holds, and an earlier call with the same idempotency key can have recorded one. Check with ${stopListCheck.invoke}. Try again with the same idempotency key. If it keeps failing, run stendar daemon stop to keep everything from starting, and cancel open orders at the exchange.`,
          );
        case 'needs_new_stop':
          return refused(
            'Refused needs_new_stop. This call stopped nothing. Send the stop with a new idempotency key.',
          );
        case 'forbidden':
        case 'unknown':
        case 'rejected':
          return refused(`Refused ${answer.stop.kind}. This call stopped nothing.`);
      }
  }
};

const publish = (input: {
  readonly runtime: IntegrationRuntime;
  readonly requestId: string;
  readonly idempotencyKey: string | undefined;
  readonly dispatched: Dispatched;
}): number => {
  const { result, report } = input.dispatched;
  writeEnvelope({ ...input, result });
  writeLine(input.runtime.stderr, report.message);
  input.runtime.setExitCode(report.exitCode);
  return report.exitCode;
};

export const reportOutcomeUnknownFailure = (
  runtime: IntegrationRuntime,
  input: {
    readonly requestId: string;
    readonly unknown: InvocationOutcomeUnknown;
    readonly advice: LostAnswerAdvice;
    readonly attemptId?: string;
    readonly recoverLogin?: '--login' | 'credential';
  },
): number => {
  writeEnvelope({
    runtime,
    requestId: input.requestId,
    result: outcomeUnknownResult(
      input.unknown,
      input.attemptId === undefined ? {} : { attemptId: input.attemptId },
    ),
  });
  runtime.stderr.write(
    `${outcomeUnknownStatement(input.unknown, { advice: input.advice, ...(input.recoverLogin === undefined ? {} : { recoverLogin: input.recoverLogin }) })}\n`,
  );
  runtime.setExitCode(integrationExitCodes.outcomeUnknown);
  return integrationExitCodes.outcomeUnknown;
};

export const stoppedText = (stopped: TerminationReceived): string =>
  `${stopped.message} before this command finished. Apart from its own cleanup, it sent no change after the stop. A change the daemon accepted before the stop stays in place.`;

export const stoppedAsFailure = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E | TerminationReceived, R> =>
  Effect.catchCause(effect, (cause): Effect.Effect<never, E | TerminationReceived> => {
    const failure = Cause.squash(cause);
    return failure instanceof TerminationReceived ? Effect.fail(failure) : Effect.failCause(cause);
  });

export const reportTransportError = (input: {
  readonly runtime: IntegrationRuntime;
  readonly cause: unknown;
  readonly secret: string | undefined;
  readonly requestId: string;
  readonly idempotencyKey: string | undefined;
}): number => {
  if (input.cause instanceof InvocationOutcomeUnknown) {
    return reportOutcomeUnknownFailure(input.runtime, {
      requestId: input.requestId,
      unknown: input.cause,
      advice: { kind: 'unnamed-state' },
    });
  }
  const { failure, made, connection: connectionFailure, told } = readFailure(input.cause);
  const details = {
    requestId: input.requestId,
    idempotencyKey: input.idempotencyKey,
    changedRequestId: made?.requestId,
  };
  const shown = (code: string, prose: string): string => {
    const safe = withoutSecret({ message: prose, secret: input.secret });
    return told(safe.length === 0 ? code : `${code}\n${safe}`);
  };
  if (failure instanceof TerminationReceived) {
    return reportCommandFailure(
      input.runtime,
      failure.exitCode,
      shown('STOPPED', stoppedText(failure)),
      { ...details, failureCode: 'STOPPED' },
    );
  }
  if (failure instanceof DaemonClockUncertain) {
    return reportCommandFailure(
      input.runtime,
      integrationExitCodes.rejection,
      shown('CLOCK_UNCERTAIN', clockUncertainMessage(failure.clock)),
      { ...details, failureCode: 'CLOCK_UNCERTAIN' },
    );
  }
  if (connectionFailure !== undefined) {
    return reportCommandFailure(
      input.runtime,
      integrationExitCodes.connectionFailure,
      shown(connectionFailure.code, connectionFailure.text),
      { ...details, failureCode: connectionFailure.code },
    );
  }
  if (failure instanceof ClientProtocolError) {
    return reportCommandFailure(
      input.runtime,
      integrationExitCodes.protocolError,
      shown(failure.code, failure.message),
      { ...details, failureCode: failure.code },
    );
  }
  const fallback = failure instanceof Error ? failure.message : 'command failed';
  const safe = withoutSecret({ message: fallback, secret: input.secret });
  return reportCommandFailure(
    input.runtime,
    integrationExitCodes.protocolError,
    told(safe.length === 0 ? 'PROTOCOL_ERROR' : safe),
    details,
  );
};

const rejectPrepared = (input: {
  readonly runtime: IntegrationRuntime;
  readonly prepared: PreparedCommand;
  readonly requestId: string;
  readonly message: string;
}): number =>
  reportCommandFailure(input.runtime, integrationExitCodes.rejection, input.message, {
    requestId: input.requestId,
    idempotencyKey: idempotencyKeyOf(input.prepared.command),
    failureCode: 'REJECTED',
  });

const secretInputInvokeMessage = 'This operation takes a secret. Use stendar connections fulfill.';

const takesSecretInput = (described: unknown): boolean => {
  if (!isRecord(described) || described.kind !== 'operation-described') return false;
  const artifact = isRecord(described.artifact) ? described.artifact : undefined;
  const schema = isRecord(artifact?.inputSchema) ? artifact.inputSchema : undefined;
  const properties = isRecord(schema?.properties) ? schema.properties : {};
  return Object.values(properties).some(
    (property) => isRecord(property) && property.writeOnly === true,
  );
};

const unknownOperationRejection = (requestId: string) =>
  InvocationRejectedSchema.parse({
    revision: INVOCATION_REJECTED_ENVELOPE_REVISION,
    kind: 'invocation-rejected',
    code: 'OPERATION_UNKNOWN',
    retryable: false,
    fieldIssues: [
      {
        revision: FIELD_ISSUE_ENVELOPE_REVISION,
        kind: 'field-issue',
        path: ['operation'],
        code: 'OPERATION_UNKNOWN',
        message: 'operation is not available',
      },
    ],
    nextActions: [],
    trace: {
      revision: TRACE_CORRELATION_ENVELOPE_REVISION,
      kind: 'trace-correlation',
      traceId: `trace_${createHash('sha256').update(requestId).digest('hex')}`,
      requestId,
    },
  });

export const recoveryOfferedFor = async (
  {
    operationId,
    idempotencyKey,
  }: Pick<ChangedOperation, 'operationId'> & {
    readonly idempotencyKey: string | undefined;
  },
  capabilities: Parameters<typeof offersRecovery>[0],
): Promise<boolean> =>
  idempotencyKey !== undefined &&
  operationId !== emergencyStopContract.operationId &&
  offersRecovery(capabilities);

export const changedOperation = (
  operationId: string,
  described: unknown,
  idempotencyKey: string | undefined,
  recoveryOffered: boolean,
): ChangedOperation | undefined => {
  const artifact =
    isRecord(described) && isRecord(described.artifact) ? described.artifact : undefined;
  const stateEffect = OperationStateEffectSchema.safeParse(artifact?.stateEffect);
  if (stateEffect.success && stateEffect.data.kind === 'read') return undefined;
  const lifecycle = OperationLifecycleSchema.safeParse(artifact?.lifecycle);
  return {
    operationId,
    ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
    recoverable: recoveryOffered && lifecycle.success && recoversByIdempotencyKey(lifecycle.data),
  };
};

const continueWithSecret = (input: {
  readonly runtime: IntegrationRuntime;
  readonly prepared: PreparedCommand;
  readonly endpoint: LocatedEndpoint;
  readonly requestId: string;
  readonly dispatchCommand: Dispatch;
  readonly secret: string;
  readonly key: ProcessSessionKey | undefined;
  readonly challenge: HumanAuthenticationChallenge | undefined;
}): Effect.Effect<number, unknown> =>
  Effect.scoped(
    Effect.gen(function* () {
      let passphrase: string | undefined;
      if (input.prepared.login) {
        const encoded = encodePassphrase(input.secret);
        if (encoded.kind === 'invalid-secret') {
          return rejectPrepared({
            runtime: input.runtime,
            prepared: input.prepared,
            requestId: input.requestId,
            message: `invalid-secret: ${encoded.reason}`,
          });
        }
        encoded.bytes.fill(0);
        passphrase = encoded.normalizedSecret;
      } else {
        const credential = ClientProtocolCredentialSchema.safeParse({
          kind: 'non-human-credential',
          secret: input.secret,
        });
        if (!credential.success) {
          return rejectPrepared({
            runtime: input.runtime,
            prepared: input.prepared,
            requestId: input.requestId,
            message: 'The credential is not accepted by the protocol.',
          });
        }
      }
      const session =
        input.prepared.login &&
        input.key !== undefined &&
        passphrase !== undefined &&
        input.challenge !== undefined
          ? yield* acquireOwnedHumanSession({
              endpoint: input.endpoint,
              key: input.key,
              stderr: input.runtime.stderr,
              authenticate: completeHumanAuthentication({
                endpoint: input.endpoint,
                key: input.key,
                passphrase,
                challenge: input.challenge,
              }),
            })
          : undefined;
      const key = input.key;
      const credentialFor = ({
        method,
        body,
        requestId,
      }: {
        readonly method: string;
        readonly body: unknown;
        readonly requestId: string;
      }) =>
        input.prepared.login && key !== undefined && session !== undefined
          ? humanSessionCredential({
              key,
              runtimeInstanceId: session.runtimeInstanceId,
              sessionId: session.sessionId,
              method,
              body,
              requestId,
            })
          : { kind: 'non-human-credential' as const, secret: input.secret };
      const describedOperationId =
        input.dispatchCommand.kind === 'invoke'
          ? input.dispatchCommand.request.operation.operationId
          : input.dispatchCommand.kind === 'query'
            ? input.dispatchCommand.request.queryKind
            : undefined;
      let changed: ChangedOperation | undefined;
      if (describedOperationId !== undefined) {
        const operationId = describedOperationId;
        const idempotencyKey =
          input.dispatchCommand.kind === 'invoke'
            ? idempotencyKeyOf(input.prepared.command)
            : undefined;
        const recoveryOffered = yield* defectOnRejection(() =>
          recoveryOfferedFor({ operationId, idempotencyKey }, () =>
            openInstallationClient(
              input.endpoint,
              credentialFor({
                method: 'client.capabilities.read',
                body: {},
                requestId: generatedRequestId(),
              }),
            ).capabilities(),
          ),
        );
        const describeRequestId = generatedRequestId();
        const described = yield* Effect.tryPromise({
          try: () =>
            lookingUp(() =>
              openInstallationClient(
                input.endpoint,
                credentialFor({
                  method: 'client.operation.describe',
                  body: {},
                  requestId: describeRequestId,
                }),
              ).describe(operationId),
            ),
          catch: (cause) => cause,
        });
        if (takesSecretInput(described)) {
          return rejectPrepared({
            runtime: input.runtime,
            prepared: input.prepared,
            requestId: input.requestId,
            message: secretInputInvokeMessage,
          });
        }
        if (
          input.dispatchCommand.kind === 'invoke' &&
          !input.prepared.login &&
          described.kind === 'operation-unavailable'
        ) {
          return publish({
            runtime: input.runtime,
            requestId: input.requestId,
            idempotencyKey: idempotencyKeyOf(input.prepared.command),
            dispatched: invokedWith(operationId, unknownOperationRejection(input.requestId)),
          });
        }
        changed =
          input.dispatchCommand.kind === 'invoke'
            ? changedOperation(operationId, described, idempotencyKey, recoveryOffered)
            : undefined;
      }
      const credential: ClientProtocolCredential = credentialFor({
        method: methodFor(input.prepared.command),
        body:
          input.dispatchCommand.kind === 'capabilities' || input.dispatchCommand.kind === 'describe'
            ? {}
            : input.dispatchCommand.request,
        requestId: input.requestId,
      });
      const lostCheck = (operationId: string): LostAnswerAdvice =>
        operationId === emergencyStopContract.operationId
          ? { kind: 'emergency-stop', route: 'invoke' }
          : { kind: 'raw-operation', operationId };
      const recoverLogin = input.prepared.login ? ('--login' as const) : ('credential' as const);
      const changing = changed;
      const sent =
        changing === undefined
          ? undefined
          : beginChange(changing, ({ unknown }) => {
              reportOutcomeUnknownFailure(input.runtime, {
                requestId: input.requestId,
                unknown,
                advice: lostCheck(changing.operationId),
                recoverLogin,
              });
            });
      const dispatched = yield* Effect.tryPromise({
        try: () =>
          settleDispatch(input.endpoint, credential, input.dispatchCommand, {
            unknownOf: (cause) => sent?.lostAfter(cause),
            requestId: () => input.requestId,
          }).finally(() => sent?.answered()),
        catch: (cause) => cause,
      });
      return yield* matchStateChange<
        Dispatched,
        InvocationOutcomeUnknown,
        Effect.Effect<number, unknown>
      >(dispatched, {
        succeeded: (answer) =>
          Effect.succeed(
            publish({
              runtime: input.runtime,
              requestId: input.requestId,
              idempotencyKey: idempotencyKeyOf(input.prepared.command),
              dispatched: answer,
            }),
          ),
        refused: (refusal) => Effect.fail(refusal),
        outcomeUnknown: (unknown) =>
          Effect.succeed(
            reportOutcomeUnknownFailure(input.runtime, {
              requestId: input.requestId,
              unknown,
              advice: lostCheck(unknown.operationId),
              recoverLogin,
            }),
          ),
      });
    }),
  );

const runPrepared = (
  runtime: IntegrationRuntime,
  prepared: PreparedCommand,
  key: ProcessSessionKey | undefined,
): Effect.Effect<number, unknown> =>
  Effect.gen(function* () {
    if (prepared.requestId !== undefined && !identifier(prepared.requestId)) {
      return rejectPrepared({
        runtime,
        prepared,
        requestId: generatedRequestId(),
        message: 'The request identifier is invalid.',
      });
    }
    const requestId = prepared.requestId ?? generatedRequestId();
    const interpreted = interpret(prepared.command, requestId);
    if (!interpreted.ok) {
      return rejectPrepared({
        runtime,
        prepared,
        requestId,
        message: interpreted.message,
      });
    }
    const endpoint = locateInstallationEndpoint({ platform: runtime.platform, env: runtime.env });
    if (endpoint.kind !== 'located') {
      return reportCommandFailure(
        runtime,
        integrationExitCodes.connectionFailure,
        `INSTALLATION_TRUST_UNAVAILABLE\n${endpoint.kind === 'invalid-override' ? trustInstruction : unreadableProfileRecordText(endpoint.path)}`,
        {
          requestId,
          idempotencyKey: idempotencyKeyOf(prepared.command),
          failureCode: 'INSTALLATION_TRUST_UNAVAILABLE',
        },
      );
    }
    const storedHuman = prepared.login ? readValidatedStoredHumanId(endpoint) : undefined;
    if (storedHuman?.kind === 'unreadable') {
      return rejectPrepared({
        runtime,
        prepared,
        requestId,
        message: 'The enrollment record cannot be read.',
      });
    }
    const loginHumanId = storedHuman?.kind === 'present' ? storedHuman.record.humanId : undefined;
    if (prepared.login && loginHumanId === undefined) {
      return rejectPrepared({
        runtime,
        prepared,
        requestId,
        message: 'enrolled human unavailable',
      });
    }
    const challenge =
      prepared.login && key !== undefined && loginHumanId !== undefined
        ? yield* beginHumanAuthentication({ endpoint, key, humanId: loginHumanId })
        : undefined;
    const secret = yield* prepared.login
      ? readLoginPassphrase({
          source: runtime,
          purpose: 'login',
          secretFd: prepared.secretFd,
          readLimit: loginPassphraseReadLimit,
          automation: prepared.automation,
        })
      : readRuledCommandSecret({
          stdin: runtime.stdin,
          stderr: runtime.stderr,
          stdinIsTTY: runtime.stdinIsTTY,
          env: runtime.env,
          markerGate: markerGate(),
          secretFd: prepared.secretFd,
          login: false,
          readFileDescriptor: runtime.readFileDescriptor,
          readLimit: secretReadLimit,
        });
    if (secret.kind === 'rejected') {
      return rejectPrepared({ runtime, prepared, requestId, message: secret.message });
    }
    return yield* secret
      .reveal((text) =>
        Effect.matchEffect(
          continueWithSecret({
            runtime,
            prepared,
            endpoint,
            requestId,
            dispatchCommand: interpreted,
            secret: text,
            key,
            challenge,
          }),
          {
            onFailure: (cause) =>
              Effect.sync(() =>
                reportTransportError({
                  runtime,
                  cause,
                  secret: text,
                  requestId,
                  idempotencyKey: idempotencyKeyOf(prepared.command),
                }),
              ),
            onSuccess: (code) => Effect.succeed(code),
          },
        ),
      )
      .pipe(Effect.ensuring(Effect.sync(() => secret.wipe())));
  });

export const executeIntegrationCommand = (
  runtime: IntegrationRuntime,
  prepared: PreparedCommand,
): Effect.Effect<number> => {
  const program = (key: ProcessSessionKey | undefined): Effect.Effect<number, unknown> =>
    runPrepared(runtime, prepared, key);
  const executed =
    prepared.login && runtime.sessionKey !== undefined
      ? program(runtime.sessionKey)
      : prepared.login
        ? withProcessSessionKey(program)
        : program(undefined);
  return Effect.matchEffect(stoppedAsFailure(executed), {
    onFailure: (cause) =>
      Effect.sync(() =>
        reportTransportError({
          runtime,
          cause,
          secret: undefined,
          requestId: prepared.requestId ?? generatedRequestId(),
          idempotencyKey: idempotencyKeyOf(prepared.command),
        }),
      ),
    onSuccess: (code) => Effect.succeed(code),
  });
};
