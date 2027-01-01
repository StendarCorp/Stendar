import type { Writable } from 'node:stream';
import { randomBytes } from 'node:crypto';
import { openSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import type { Command } from 'commander';
import {
  matchStateChange,
  ScopedOperationSchema,
  settleStateChange,
  type ClientProtocolError,
  type DescribeResult,
  type InvocationResult,
  type StateChangeBranches,
  type StateChangeSettlement,
} from '@stendar/client-protocol';
import type { ApprovalValidity } from '@stendar/control/authority/approval-settings';
import {
  SECRET_MATERIAL_SHAPED_CODE,
  controlChangeRequestId,
  CONTROL_CHANGE_READ_OPERATION,
  CONTROL_CHANGE_SAME_TERMS_OPERATION,
  CONTROL_CHANGE_WITHDRAW_OPERATION,
  ISSUANCE_SECRET_REVEAL_OPERATION,
} from '@stendar/control/authority/control-changes';
import {
  CONTROL_CHANGE_ACCEPT_OPERATION,
  CONTROL_CHANGE_DECIDE_OPERATION,
  decisionChallengeMaterial,
  DECISION_BEGIN_OPERATION,
  DECISION_DECLINE_OPERATION,
} from '@stendar/control/authority/decisions';
import {
  controlChangeCreateContract,
  controlChangeRequestContracts,
} from '@stendar/control/authority/operations';
import {
  canonicalJsonBytes,
  invocationOutcome,
  type OperationContract,
} from '@stendar/control/contracts';
import {
  DisclosureFailureSchema,
  FieldIssueWireSchema,
  InvocationRejectedSchema,
  type InvocationRejected,
} from '@stendar/control/contracts/domain-envelopes';
import { posixWord } from '@stendar/control/contracts/shell-words';
import { CHALLENGE_BEGIN_METHOD } from '@stendar/control/identity/sessions/assembly';
import {
  unreadableProfileRecordText,
  type InstallationLayoutRefusal,
} from '@stendar/control/lifecycle';
import {
  isAnswered,
  type AnyContract,
  type Asked,
  type ClientOperation,
  type ReadContract,
} from '@stendar/operation-client';
import { Effect } from 'effect';
import {
  readAnswer,
  type CheckedAnswer,
  type CheckedConnection,
  type Turned,
  type TurnedAway,
} from './checked-answers.js';
import {
  generatedRequestId,
  integrationExitCodes,
  type IntegrationRuntime,
  type NotPromise,
} from './execute.js';
import {
  activeSameTerms,
  isGrantKind,
  sameTermsDeclined,
  sameTermsDisclosures,
  sameTermsRead,
  withdrawalOutcome,
  type ActiveSameTerms,
  type SameTerms,
  type SameTermsOutcome,
  type WithdrawalOutcome,
} from './curated-same-terms.js';
import { isTerminalOutput, joined, literal, numeral, type TermsText } from './terminal-terms.js';
import {
  InvocationOutcomeUnknown,
  knowing,
  lostAnswerOf,
  outcomeUnknownResult,
  reportingLostAnswers,
  type LostAnswerReport,
  type LostAnswerReporting,
  outcomeUnknownStatement,
} from './outcome-unknown.js';
import { descriptorSharesAny, outputDescriptorWritable, readOpenedFile } from './secret-input.js';
import type { AcceptanceProof } from './terms-confirmation.js';

interface CuratedSession {
  readonly humanId: string;
  readonly sessionId: string;
  readonly runtimeInstanceId: string;
}

export interface ChallengeSignatureInput {
  readonly challengeId: string;
  readonly challenge: string;
  readonly operation: string;
  readonly materialVersions: Readonly<Record<string, number>>;
}

type InvokeArguments = readonly [
  operationId: string,
  input?: unknown,
  durableIdentity?: {
    readonly idempotencyKey: string;
    readonly callerRequestId: string;
  },
];

export type RuntimeReply = InvocationResult | UnavailableDiscoveryResult;

export interface CuratedConnection extends CheckedConnection {
  readonly session: CuratedSession;
  readonly lastRequestId: () => string | undefined;
  readonly capabilities: () => Promise<unknown>;
  readonly invoke: (...request: InvokeArguments) => Promise<unknown>;
  readonly reply: (...request: InvokeArguments) => Promise<RuntimeReply>;
  readonly beginFreshChallenge: (
    operation: string,
    materialVersions: Readonly<Record<string, number>>,
  ) => Promise<unknown>;
  readonly decisionSignature: (input: ChallengeSignatureInput) => string;
  readonly sessionProof: (
    methodId: string,
    payload: Uint8Array,
    requestId: string,
  ) => Readonly<Record<string, unknown>>;
}

export type ReadConnection = Pick<CuratedConnection, 'invoke' | 'lastRequestId'>;

export interface CuratedRuntime {
  readonly stdout: { readonly write: (text: string) => unknown };
  readonly stderr: Writable;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly connect: () => CuratedConnection | Promise<CuratedConnection>;
  readonly writeDescriptor: (fd: number, text: string) => void;
}

export type CuratedOutput = Pick<CuratedRuntime, 'stdout' | 'stderr'>;

export type CuratedPresentation = CuratedOutput & {
  readonly afterOutput: (text: string) => void;
};

export type CuratedBinder<C> = (
  command: Command,
  prepare: (...args: unknown[]) => { readonly command: C; readonly secretFd?: number | undefined },
) => void;

export type RecordValue = Readonly<Record<string, unknown>>;

export type AcceptanceConfirmation =
  | { readonly kind: 'proceed'; readonly proof: AcceptanceProof }
  | { readonly kind: 'refused'; readonly exitCode: number };

const isRecordValue = (value: unknown): value is RecordValue =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export const record = (value: unknown): RecordValue | undefined =>
  isRecordValue(value) ? value : undefined;

export const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value.length > 0 ? value : undefined;

export const integer = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isSafeInteger(value) ? value : undefined;

export const descriptor = (value: string | undefined): number | undefined => {
  if (value === undefined || !/^[0-9]+$/u.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
};

export const givenDescriptor = (value: unknown): number | 'malformed' | undefined =>
  value === undefined ? undefined : (descriptor(text(value)) ?? 'malformed');

export const secretFd = (options: unknown): number | undefined =>
  descriptor(text(record(options)?.secretFd));

export const listLimit = (value: unknown): number | undefined => {
  if (value === undefined) return undefined;
  const parsed = descriptor(text(value));
  if (parsed === undefined) throw new Error('--limit must be a non-negative integer.');
  return parsed;
};

const DOCUMENT_FILE_BYTE_LIMIT = 16_384;

const unreadableDocumentFile = (cause?: unknown): Error =>
  new Error(`--file must name a readable JSON file of at most ${DOCUMENT_FILE_BYTE_LIMIT} bytes.`, {
    cause,
  });

const notOneJsonObject = (cause?: unknown): Error =>
  new Error('--file must contain one JSON object.', { cause });

export const documentFromFile = (path: unknown): RecordValue => {
  if (typeof path !== 'string') throw unreadableDocumentFile();
  let bytes: Buffer;
  try {
    bytes = readOpenedFile({ fd: openSync(path, 'r'), limit: DOCUMENT_FILE_BYTE_LIMIT + 1 });
  } catch (cause) {
    throw unreadableDocumentFile(cause);
  }
  if (bytes.byteLength > DOCUMENT_FILE_BYTE_LIMIT) throw unreadableDocumentFile();
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch (cause) {
    throw notOneJsonObject(cause);
  }
  const document = record(parsed);
  if (document === undefined) throw notOneJsonObject();
  return document;
};

export const durationMilliseconds = (value: string): number | undefined => {
  const match = /^([1-9][0-9]*)(m|h|d)$/u.exec(value);
  if (match === null) return undefined;
  const unit = match[2] === 'm' ? 60_000 : match[2] === 'h' ? 3_600_000 : 86_400_000;
  const milliseconds = Number(match[1]) * unit;
  return Number.isSafeInteger(milliseconds) ? milliseconds : undefined;
};

export const durationText = (milliseconds: number): string => {
  if (milliseconds % 86_400_000 === 0) return `${String(milliseconds / 86_400_000)}d`;
  if (milliseconds % 3_600_000 === 0) return `${String(milliseconds / 3_600_000)}h`;
  return `${String(milliseconds / 60_000)}m`;
};

export const approvalValidityFromText = (value: string): ApprovalValidity | undefined => {
  if (value === 'no-expiry') return { kind: 'no_expiry' };
  const milliseconds = durationMilliseconds(value);
  return milliseconds === undefined ? undefined : { kind: 'milliseconds', milliseconds };
};

export const output = <T>(runtime: CuratedOutput, value: NotPromise<T>): void => {
  runtime.stdout.write(`${JSON.stringify(value)}\n`);
};

export const commandResultLine = <T>(input: {
  readonly exitCode: number;
  readonly requestId: string;
  readonly result: NotPromise<T>;
}): string =>
  `${JSON.stringify(input.exitCode === 0 ? input.result : { requestId: input.requestId, result: input.result })}\n`;

export const reportInvalidInstallationPaths = (
  runtime: IntegrationRuntime,
  refusal: InstallationLayoutRefusal,
): void => {
  reportResult(runtime, integrationExitCodes.protocolError, {
    kind: 'command-failed',
    code: 'INVALID_INSTALLATION_PATHS',
  });
  if (refusal.kind === 'unreadable-profile-record') {
    runtime.stderr.write(`${unreadableProfileRecordText(refusal.path)}\n`);
  }
};

export const reportResult = (
  runtime: IntegrationRuntime,
  exitCode: number,
  result: unknown,
): void => {
  runtime.stdout.write(commandResultLine({ exitCode, requestId: generatedRequestId(), result }));
  runtime.setExitCode(exitCode);
};

export const containsSecretField = (value: unknown): boolean => {
  if (Array.isArray(value)) return value.some(containsSecretField);
  const source = record(value);
  if (source === undefined) return false;
  return Object.entries(source).some(
    ([key, entry]) =>
      key.toLowerCase().includes('secret') ||
      key.toLowerCase().includes('passphrase') ||
      containsSecretField(entry),
  );
};

export const malformed = (runtime: CuratedOutput): number => {
  output(runtime, { kind: 'command-failed', code: 'MALFORMED_RESPONSE' });
  runtime.stderr.write('malformed runtime response\n');
  return 3;
};

export const reportOutcomeUnknown = (
  runtime: CuratedOutput,
  unknown: InvocationOutcomeUnknown,
  { advice, requestId }: LostAnswerReport,
): number => {
  output(runtime, outcomeUnknownResult(unknown, requestId === undefined ? {} : { requestId }));
  runtime.stderr.write(
    `${outcomeUnknownStatement(unknown, { advice, ...(requestId === undefined ? {} : { requestId }) })}\n`,
  );
  return integrationExitCodes.outcomeUnknown;
};

export const writeCommandResults = (
  stdout: CuratedOutput['stdout'],
  input: {
    readonly printed: readonly string[];
    readonly exitCode: number;
    readonly connection: Pick<CuratedConnection, 'lastRequestId'> | undefined;
  },
): void => {
  const requestId = input.connection?.lastRequestId() ?? generatedRequestId();
  for (const line of input.printed) {
    const result: unknown = JSON.parse(line);
    stdout.write(commandResultLine({ exitCode: input.exitCode, requestId, result }));
  }
};

export const reportingLostAnswersFor = (
  runtime: CuratedOutput & { readonly connection: Pick<CuratedConnection, 'lastRequestId'> },
  reporting: LostAnswerReporting,
) =>
  reportingLostAnswers(reporting, (unknown, lost) =>
    reportOutcomeUnknownEnvelope(runtime, runtime.connection, unknown, lost),
  );

export const reportOutcomeUnknownEnvelope = (
  runtime: CuratedOutput,
  connection: Pick<CuratedConnection, 'lastRequestId'>,
  unknown: InvocationOutcomeUnknown,
  lost: LostAnswerReport,
): number => {
  const printed: string[] = [];
  const exitCode = reportOutcomeUnknown(
    { stdout: { write: (line: string) => printed.push(line) }, stderr: runtime.stderr },
    unknown,
    lost,
  );
  writeCommandResults(runtime.stdout, { printed, exitCode, connection });
  return exitCode;
};

export type OutcomeContract = Pick<OperationContract, 'operationId' | 'resultOutcomes'>;

const carriesClassifyingField = (contract: OutcomeContract, answer: RecordValue): boolean => {
  switch (contract.resultOutcomes.kind) {
    case 'by-result-kind':
      return typeof answer.kind === 'string';
    case 'by-accepted-flag':
      return typeof answer.accepted === 'boolean';
    case 'always-succeeded':
      return true;
  }
};

export const validatedRefusal = (
  contract: Pick<OperationContract, 'operationId' | 'resultOutcomes' | 'output'>,
  value: unknown,
): boolean => {
  const answer = record(value);
  if (answer === undefined) return false;
  if (runtimeRefusal(answer, contract.operationId) !== undefined) return true;
  const parsed = contract.output.safeParse(answer);
  return (
    parsed.success && invocationOutcome(contract.resultOutcomes, parsed.data).kind === 'refused'
  );
};

export const presentAnswer = <Contract extends AnyContract>(
  runtime: CuratedOutput,
  { kind, answer }: CheckedAnswer<Contract>,
): number => {
  if (!isAnswered(answer) || containsSecretField(answer.output)) return malformed(runtime);
  output(runtime, answer.output);
  return kind === 'succeeded' ? integrationExitCodes.success : integrationExitCodes.rejection;
};

export const presentedRead = <Contract extends ReadContract>(
  runtime: CuratedOutput,
  connection: CheckedConnection,
  operation: ClientOperation<Contract>,
  asked: Asked<Contract>,
): Effect.Effect<number, unknown> =>
  readAnswer(connection, operation, asked).pipe(
    Effect.map((answered) => presentAnswer(runtime, answered)),
  );

export const reportTurnedAway = (runtime: CuratedOutput, { turned }: TurnedAway): number => {
  const refusal = refusalOf(turned);
  output(runtime, refusal.result);
  for (const line of refusalLines(refusal)) runtime.stderr.write(`${line}\n`);
  return integrationExitCodes.rejection;
};

const refusalOf = (turned: Turned): RuntimeRefusal => {
  if (turned.kind === 'unavailable') {
    const { operationId, described } = turned;
    const result: UnavailableDiscoveryResult = {
      kind: 'operation-unavailable',
      operationId,
      ...(described === undefined
        ? {}
        : { restoringUnit: described.restoringUnit, blocker: described.blocker }),
    };
    return { kind: 'unavailable', result };
  }
  const { rejection } = turned;
  return rejection.kind === 'disclosure-failure'
    ? {
        kind: 'disclosure-failed',
        result: rejection,
        diagnosticReference: rejection.diagnosticReference,
      }
    : { kind: 'rejected', result: rejection, rejection };
};

export const contractExitCode = (contract: OutcomeContract, value: unknown): number => {
  const answer = record(value);
  if (answer === undefined) return integrationExitCodes.protocolError;
  if (runtimeRefusal(answer, contract.operationId) !== undefined) {
    return integrationExitCodes.rejection;
  }
  if (!carriesClassifyingField(contract, answer)) return integrationExitCodes.protocolError;
  return invocationOutcome(contract.resultOutcomes, answer).kind === 'succeeded'
    ? integrationExitCodes.success
    : integrationExitCodes.rejection;
};

export const durableIdentity = (
  prefix: string,
): { readonly idempotencyKey: string; readonly callerRequestId: string } => ({
  idempotencyKey: `${prefix}-${randomBytes(16).toString('hex')}`,
  callerRequestId: `cli-${randomBytes(16).toString('hex')}`,
});

export type CuratedStateChangeBranches<A> = StateChangeBranches<
  unknown,
  InvocationOutcomeUnknown,
  Effect.Effect<A, unknown>
>;

const commandReports = {
  refused: (refusal: ClientProtocolError) => Effect.fail(refusal),
  outcomeUnknown: (unknown: InvocationOutcomeUnknown) => Effect.fail(unknown),
};

type ChangingConnection = Partial<Pick<CuratedConnection, 'lastRequestId'>>;

const settlement = (
  connection: ChangingConnection,
): StateChangeSettlement<InvocationOutcomeUnknown> => ({
  unknownOf: lostAnswerOf,
  requestId: () => connection.lastRequestId?.(),
});

export const changeState = <A>(
  connection: Pick<CuratedConnection, 'invoke'> & ChangingConnection,
  branches: CuratedStateChangeBranches<A>,
  ...request: InvokeArguments
): Effect.Effect<A, unknown> =>
  Effect.tryPromise({
    try: () => settleStateChange(() => connection.invoke(...request), settlement(connection)),
    catch: (cause) => cause,
  }).pipe(Effect.flatMap((change) => matchStateChange(change, branches)));

export const replyToChange = (
  connection: Pick<CuratedConnection, 'reply'> & ChangingConnection,
  ...request: InvokeArguments
): Effect.Effect<RuntimeReply, unknown> =>
  Effect.tryPromise({
    try: () => settleStateChange(() => connection.reply(...request), settlement(connection)),
    catch: (cause) => cause,
  }).pipe(
    Effect.flatMap((change) =>
      matchStateChange<
        RuntimeReply,
        InvocationOutcomeUnknown,
        Effect.Effect<RuntimeReply, unknown>
      >(change, { succeeded: (reply) => Effect.succeed(reply), ...commandReports }),
    ),
  );

export const succeededOrReported = {
  succeeded: (value: unknown) => Effect.succeed(value),
  ...commandReports,
};

export const CURSOR_PAGE_LIMIT = 10;

export type CursorFind =
  | { readonly kind: 'found'; readonly entry: RecordValue }
  | { readonly kind: 'missing' }
  | { readonly kind: 'unfinished'; readonly cursor: string }
  | { readonly kind: 'refused'; readonly result: unknown }
  | { readonly kind: 'malformed' };

export type CursorCollect =
  | { readonly kind: 'collected'; readonly more: boolean }
  | { readonly kind: 'refused'; readonly result: unknown }
  | { readonly kind: 'malformed' };

interface CursorPageRequest {
  readonly operationId: string;
  readonly limit: number;
  readonly entries: (listed: RecordValue) => unknown;
}

type CursorPage =
  | {
      readonly kind: 'page';
      readonly entries: readonly unknown[];
      readonly nextCursor: string | null;
    }
  | { readonly kind: 'refused'; readonly result: unknown }
  | { readonly kind: 'malformed' };

const readCursorPage = (
  connection: CuratedConnection,
  input: CursorPageRequest & {
    readonly cursor: string | undefined;
    readonly requested: Set<string>;
  },
): Effect.Effect<CursorPage, unknown> =>
  Effect.gen(function* () {
    const read = yield* changeState(connection, succeededOrReported, input.operationId, {
      limit: input.limit,
      ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
    });
    const listed = record(read);
    if (listed === undefined || containsSecretField(read)) return { kind: 'malformed' };
    if (listed.kind !== 'listed') return { kind: 'refused', result: read };
    const entries = input.entries(listed);
    if (!Array.isArray(entries)) return { kind: 'malformed' };
    if (listed.nextCursor === null) return { kind: 'page', entries, nextCursor: null };
    const next = text(listed.nextCursor);
    if (next === undefined || input.requested.has(next)) return { kind: 'malformed' };
    input.requested.add(next);
    return { kind: 'page', entries, nextCursor: next };
  });

export const findInCursorPages = (
  connection: CuratedConnection,
  input: CursorPageRequest & {
    readonly matches: (entry: RecordValue) => boolean;
    readonly cursor?: string;
  },
): Effect.Effect<CursorFind, unknown> =>
  Effect.gen(function* () {
    const requested = new Set<string>(input.cursor === undefined ? [] : [input.cursor]);
    let cursor = input.cursor;
    for (let page = 0; page < CURSOR_PAGE_LIMIT; page += 1) {
      const read = yield* readCursorPage(connection, { ...input, cursor, requested });
      if (read.kind !== 'page') return read;
      const found = read.entries
        .map((entry) => record(entry))
        .find((entry) => entry !== undefined && input.matches(entry));
      if (found !== undefined) return { kind: 'found', entry: found };
      if (read.nextCursor === null) return { kind: 'missing' };
      cursor = read.nextCursor;
    }
    return cursor === undefined ? { kind: 'missing' } : { kind: 'unfinished', cursor };
  });

export const collectCursorPages = (
  connection: CuratedConnection,
  input: CursorPageRequest & {
    readonly collect: (entries: readonly unknown[]) => 'collected' | 'malformed';
  },
): Effect.Effect<CursorCollect, unknown> =>
  Effect.gen(function* () {
    const requested = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < CURSOR_PAGE_LIMIT; page += 1) {
      const read = yield* readCursorPage(connection, { ...input, cursor, requested });
      if (read.kind !== 'page') return read;
      if (input.collect(read.entries) === 'malformed') return { kind: 'malformed' };
      if (read.nextCursor === null) return { kind: 'collected', more: false };
      cursor = read.nextCursor;
    }
    return { kind: 'collected', more: true };
  });

export const simple = (
  runtime: CuratedRuntime,
  connection: CuratedConnection,
  contract: OutcomeContract,
  input: unknown,
  identity?: ReturnType<typeof durableIdentity>,
): Effect.Effect<number, unknown> =>
  Effect.gen(function* () {
    const result = yield* identity === undefined
      ? changeState(connection, succeededOrReported, contract.operationId, input)
      : changeState(connection, succeededOrReported, contract.operationId, input, identity);
    if (record(result) === undefined || containsSecretField(result)) return malformed(runtime);
    output(runtime, result);
    return contractExitCode(contract, result);
  });

export const assignment = (
  request: RecordValue,
): { readonly assignedHumanId: string; readonly version: number } | null | undefined => {
  if (request.assignment === null) return null;
  const value = record(request.assignment);
  if (value === undefined) return undefined;
  const assignedHumanId = text(value.assignedHumanId);
  const version = integer(value.version);
  return assignedHumanId === undefined || version === undefined
    ? undefined
    : { assignedHumanId, version };
};

const challengeFacts = (
  value: unknown,
):
  | {
      readonly challengeId: string;
      readonly challenge: string;
      readonly prompt: RecordValue;
    }
  | undefined => {
  const begun = record(value);
  if (begun?.kind !== 'begun') return undefined;
  const challengeId = text(begun.challengeId);
  const challenge = text(begun.challenge);
  const prompt = record(begun.prompt);
  if (challengeId === undefined || challenge === undefined || prompt === undefined) {
    return undefined;
  }
  return { challengeId, challenge, prompt };
};

export type RequestDecision =
  | { readonly outcome: 'accepted'; readonly proof: AcceptanceProof }
  | { readonly outcome: 'rejected' };

export type DecisionAnswer =
  | { readonly kind: 'malformed' }
  | { readonly kind: 'answered'; readonly contract: OutcomeContract; readonly answer: unknown };

export const decide = (
  connection: CuratedConnection,
  request: RecordValue,
  decision: RequestDecision,
): Effect.Effect<DecisionAnswer, unknown> => {
  if (
    decision.outcome === 'accepted' &&
    !isDeepStrictEqual(decision.proof.proposal, request.proposal)
  ) {
    return Effect.succeed({ kind: 'malformed' } as const);
  }
  return decideRequest(
    connection,
    request,
    decision.outcome === 'accepted'
      ? { outcome: 'accepted', basis: decision.proof }
      : { outcome: 'rejected' },
  );
};

class CreatedByThisCommand {
  readonly #requestId: string;
  constructor(requestId: string) {
    this.#requestId = requestId;
  }
  get requestId(): string {
    return this.#requestId;
  }
}

type AcceptanceBasis = AcceptanceProof | CreatedByThisCommand;

const decideRequest = (
  connection: CuratedConnection,
  request: RecordValue,
  decision:
    | { readonly outcome: 'accepted'; readonly basis: AcceptanceBasis }
    | { readonly outcome: 'rejected' },
): Effect.Effect<DecisionAnswer, unknown> =>
  Effect.gen(function* () {
    const { outcome } = decision;
    const requestId = text(request.id);
    const assigned = record(request.assignment);
    const requestRevisionDigest = text(request.revisionDigest);
    const recordVersion = integer(request.recordVersion);
    const decisionEpoch = integer(request.decisionEpoch);
    const assignmentVersion = integer(assigned?.version);
    const humanAuthorityEpoch = integer(assigned?.humanAuthorityEpoch);
    if (
      requestId === undefined ||
      requestRevisionDigest === undefined ||
      recordVersion === undefined ||
      decisionEpoch === undefined ||
      assignmentVersion === undefined ||
      humanAuthorityEpoch === undefined
    ) {
      return { kind: 'malformed' };
    }
    if (assignmentVersion !== 1) return { kind: 'malformed' };
    if (decision.outcome === 'accepted' && decision.basis.requestId !== requestId) {
      return { kind: 'malformed' };
    }
    let materialVersions: Readonly<Record<string, number>>;
    try {
      materialVersions = decisionChallengeMaterial({
        id: controlChangeRequestId(requestId),
        revisionDigest: requestRevisionDigest,
        recordVersion,
        decisionEpoch,
        assignment: {
          version: assignmentVersion,
          humanAuthorityEpoch,
        },
      });
    } catch {
      return { kind: 'malformed' };
    }
    const proofPayload = canonicalJsonBytes({
      materialVersions,
      operation: CONTROL_CHANGE_DECIDE_OPERATION,
    });
    const proofRequestId = `decision-proof-${randomBytes(12).toString('hex')}`;
    const begun = yield* changeState(connection, succeededOrReported, DECISION_BEGIN_OPERATION, {
      requestId,
      sessionId: connection.session.sessionId,
      proof: connection.sessionProof(CHALLENGE_BEGIN_METHOD, proofPayload, proofRequestId),
    });
    if (record(begun)?.kind !== 'begun') {
      return { kind: 'answered', contract: controlChangeRequestContracts.begin, answer: begun };
    }
    const challenge = challengeFacts(begun);
    if (challenge === undefined) return { kind: 'malformed' };
    const promptVersion = integer(challenge.prompt.requestVersion);
    const promptRevisionDigest = text(challenge.prompt.revisionDigest);
    const promptAssignmentVersion = integer(record(challenge.prompt.route)?.assignmentVersion);
    if (
      promptVersion === undefined ||
      promptRevisionDigest === undefined ||
      promptAssignmentVersion === undefined
    ) {
      return { kind: 'malformed' };
    }
    const signature = connection.decisionSignature({
      challengeId: challenge.challengeId,
      challenge: challenge.challenge,
      operation: CONTROL_CHANGE_DECIDE_OPERATION,
      materialVersions,
    });
    const issuesCredential =
      outcome === 'accepted' && record(request.proposal)?.kind === 'issue_credential';
    const answer = yield* changeState(
      connection,
      {
        succeeded: Effect.succeed,
        refused: commandReports.refused,
        outcomeUnknown: Effect.fail,
      },
      outcome === 'accepted' ? CONTROL_CHANGE_ACCEPT_OPERATION : DECISION_DECLINE_OPERATION,
      {
        requestId,
        expectedRecordVersion: promptVersion,
        expectedRevisionDigest: promptRevisionDigest,
        expectedAssignmentVersion: promptAssignmentVersion,
        ...(outcome === 'accepted' ? {} : { outcome }),
        sessionId: connection.session.sessionId,
        challengeId: challenge.challengeId,
        challenge: challenge.challenge,
        signature,
      },
    ).pipe(knowing(issuesCredential ? { credentialRequestId: requestId } : {}));
    return {
      kind: 'answered',
      contract:
        outcome === 'accepted'
          ? controlChangeRequestContracts.accept
          : controlChangeRequestContracts.decline,
      answer,
    };
  });

export type ControlChangeAcceptance =
  | { readonly kind: 'rejected'; readonly result: RecordValue }
  | { readonly kind: 'malformed' }
  | {
      readonly kind: 'pending';
      readonly requestId: string;
      readonly reason: 'unassigned' | 'assigned-elsewhere';
    }
  | {
      readonly kind: 'refused-same-terms';
      readonly refused: ActiveSameTerms;
      readonly outcome: SameTermsOutcome;
    }
  | { readonly kind: 'refused-by-human'; readonly exitCode: number }
  | {
      readonly kind: 'decided';
      readonly requestId: string;
      readonly contract: OutcomeContract;
      readonly decision: unknown;
    };

const withdrawCreatedRequest = (
  connection: CuratedConnection,
  requestId: string,
): Effect.Effect<WithdrawalOutcome> =>
  changeState(
    connection,
    {
      succeeded: (withdrawn: unknown) =>
        Effect.succeed(withdrawalOutcome({ requestId, answer: text(record(withdrawn)?.kind) })),
      refused: () =>
        Effect.succeed(withdrawalOutcome({ requestId, answer: undefined, failure: 'refused' })),
      outcomeUnknown: () =>
        Effect.succeed(withdrawalOutcome({ requestId, answer: undefined, failure: 'answer-lost' })),
    },
    CONTROL_CHANGE_WITHDRAW_OPERATION,
    { requestId },
  ).pipe(
    Effect.catch(() =>
      Effect.succeed(
        withdrawalOutcome({ requestId, answer: undefined, failure: 'connection-failed' }),
      ),
    ),
  );

type SameTermsPreview =
  | { readonly kind: 'previewed'; readonly sameTerms: SameTerms | null }
  | { readonly kind: 'malformed' };

const previewSameTerms = (
  connection: CuratedConnection,
  proposal: RecordValue,
): Effect.Effect<SameTermsPreview, unknown> =>
  Effect.gen(function* () {
    const kind = text(proposal.kind);
    if (!isGrantKind(kind)) return { kind: 'previewed', sameTerms: null };
    const answer = yield* changeState(
      connection,
      succeededOrReported,
      CONTROL_CHANGE_SAME_TERMS_OPERATION,
      {
        proposal,
      },
    );
    const previewed = record(answer);
    if (previewed === undefined || containsSecretField(answer)) return { kind: 'malformed' };
    if (previewed.kind === 'invalid-request') return { kind: 'previewed', sameTerms: null };
    if (previewed.kind !== 'previewed') return { kind: 'malformed' };
    const read = sameTermsRead(previewed.sameTerms, kind);
    return read.kind === 'malformed'
      ? { kind: 'malformed' }
      : { kind: 'previewed', sameTerms: read.sameTerms };
  });

export type ControlChangeConfirmation =
  | { readonly kind: 'confirmed' }
  | { readonly kind: 'refused'; readonly exitCode: number };

const readActiveSameTerms = (
  connection: CuratedConnection,
  input: { readonly requestId: string; readonly kind: string | undefined },
): Effect.Effect<ActiveSameTerms | undefined, unknown> =>
  !isGrantKind(input.kind)
    ? Effect.succeed(undefined)
    : Effect.map(
        changeState(
          connection,
          {
            succeeded: (opened: unknown) => Effect.succeed(opened),
            refused: () => Effect.succeed(undefined),
            outcomeUnknown: () => Effect.succeed(undefined),
          },
          CONTROL_CHANGE_READ_OPERATION,
          { requestId: input.requestId },
        ),
        (opened) => {
          const visible = record(opened);
          if (visible?.kind !== 'visible') return undefined;
          const read = sameTermsRead(visible.sameTerms, input.kind);
          return read.kind === 'malformed' ? undefined : activeSameTerms(read.sameTerms);
        },
      );

export const createAndAcceptControlChange = (
  connection: CuratedConnection,
  input: {
    readonly proposal: RecordValue;
    readonly keyPrefix: string;
    readonly disclose?: { readonly write: (notice: string) => unknown };
    readonly confirmBeforeCreate?: (
      notices: readonly TermsText[],
    ) => Effect.Effect<ControlChangeConfirmation, unknown>;
  },
): Effect.Effect<ControlChangeAcceptance, unknown> =>
  Effect.gen(function* () {
    const proposedKind = text(input.proposal.kind);
    const preview = yield* previewSameTerms(connection, input.proposal);
    if (preview.kind === 'malformed') return { kind: 'malformed' };
    const twin = activeSameTerms(preview.sameTerms);
    if (twin !== undefined) {
      return { kind: 'refused-same-terms', refused: twin, outcome: { kind: 'not-created' } };
    }
    const notices = sameTermsDisclosures(preview.sameTerms);
    if (input.confirmBeforeCreate === undefined) {
      for (const notice of notices) input.disclose?.write(`${notice}\n`);
    } else {
      const confirmation = yield* input.confirmBeforeCreate(notices);
      if (confirmation.kind === 'refused') {
        return { kind: 'refused-by-human', exitCode: confirmation.exitCode };
      }
    }
    const identity = durableIdentity(input.keyPrefix);
    const lostCreate =
      input.proposal.kind === 'issue_credential' ? 'credential-request' : 'control-change';
    const created = yield* changeState(
      connection,
      succeededOrReported,
      controlChangeCreateContract.operationId,
      { ...identity, proposal: input.proposal },
      identity,
    ).pipe(knowing({ known: { kind: 'lost-create', create: lostCreate } }));
    const result = record(created);
    const createdExitCode = contractExitCode(controlChangeCreateContract, created);
    if (createdExitCode === integrationExitCodes.protocolError) return { kind: 'malformed' };
    if (result !== undefined && createdExitCode !== integrationExitCodes.success) {
      return { kind: 'rejected', result };
    }
    const request = record(result?.request);
    const requestId = text(request?.id);
    if (request === undefined || requestId === undefined) return { kind: 'malformed' };
    const read = sameTermsRead(result?.sameTerms, proposedKind);
    if (read.kind === 'malformed') return { kind: 'malformed' };
    const assigned = assignment(request);
    if (assigned === null) return { kind: 'pending', requestId, reason: 'unassigned' };
    if (assigned === undefined) return { kind: 'malformed' };
    if (assigned.assignedHumanId !== connection.session.humanId) {
      return { kind: 'pending', requestId, reason: 'assigned-elsewhere' };
    }
    const appeared = activeSameTerms(read.sameTerms);
    if (appeared !== undefined) {
      return {
        kind: 'refused-same-terms',
        refused: appeared,
        outcome: yield* withdrawCreatedRequest(connection, requestId),
      };
    }
    const decision = yield* decideRequest(connection, request, {
      outcome: 'accepted',
      basis: new CreatedByThisCommand(requestId),
    }).pipe(knowing({ known: { kind: 'created-request', requestId } }));
    if (decision.kind === 'malformed') return { kind: 'malformed' };
    if (
      decision.contract === controlChangeRequestContracts.accept &&
      record(decision.answer)?.kind === 'action_stale'
    ) {
      const accepted = yield* readActiveSameTerms(connection, { requestId, kind: proposedKind });
      if (accepted !== undefined) {
        return {
          kind: 'refused-same-terms',
          refused: accepted,
          outcome: yield* withdrawCreatedRequest(connection, requestId),
        };
      }
    }
    return { kind: 'decided', requestId, contract: decision.contract, decision: decision.answer };
  });

export const declinedForActiveSameTerms = (
  runtime: CuratedPresentation,
  input: { readonly refused: ActiveSameTerms; readonly outcome: SameTermsOutcome },
): number => {
  const declined = sameTermsDeclined(input.refused, input.outcome);
  output(runtime, declined.result);
  runtime.afterOutput(`${declined.message}\n`);
  return 2;
};

export const revealIssuanceSecret = (
  connection: CuratedConnection,
  credentialId: string,
): Effect.Effect<string | undefined> =>
  changeState(
    connection,
    {
      succeeded: (revealed: unknown) => {
        const reveal = record(revealed);
        return Effect.succeed(
          reveal?.kind === 'revealed' && reveal.credentialId === credentialId
            ? text(reveal.secret)
            : undefined,
        );
      },
      refused: () => Effect.succeed(undefined),
      outcomeUnknown: () => Effect.succeed(undefined),
    },
    ISSUANCE_SECRET_REVEAL_OPERATION,
    { credentialId },
  ).pipe(
    knowing({ known: { kind: 'issued-credential', credentialId } }),
    Effect.catch(() => Effect.succeed(undefined)),
  );

export const refused = (runtime: CuratedOutput, result: RecordValue): number => {
  const issues = FieldIssueWireSchema.array().default([]).safeParse(result.fieldIssues);
  if (containsSecretField(result) || !issues.success) return malformed(runtime);
  output(runtime, result);
  for (const issue of issues.data) {
    if (issue.code === SECRET_MATERIAL_SHAPED_CODE)
      runtime.stderr.write(`${issue.path.join('.')}: ${issue.message}\n`);
  }
  return 2;
};

export const refusedByContract = (
  runtime: CuratedOutput,
  contract: OutcomeContract,
  result: RecordValue,
): number => {
  const exitCode = contractExitCode(contract, result);
  if (exitCode === integrationExitCodes.protocolError) return malformed(runtime);
  const shown = refused(runtime, result);
  return shown === integrationExitCodes.rejection ? exitCode : shown;
};

type RuntimeRefusal =
  | {
      readonly kind: 'rejected';
      readonly result: RecordValue;
      readonly rejection: InvocationRejected;
    }
  | {
      readonly kind: 'disclosure-failed';
      readonly result: RecordValue;
      readonly diagnosticReference: string;
    }
  | { readonly kind: 'unavailable'; readonly result: RecordValue };

export const runtimeRefusal = (
  result: RecordValue,
  operationId: string,
): RuntimeRefusal | undefined => {
  const rejected = InvocationRejectedSchema.safeParse(result);
  if (rejected.success) return { kind: 'rejected', result, rejection: rejected.data };
  const disclosure = DisclosureFailureSchema.safeParse(result);
  if (disclosure.success) {
    return {
      kind: 'disclosure-failed',
      result,
      diagnosticReference: disclosure.data.diagnosticReference,
    };
  }
  return unavailableRefusal(result, operationId);
};

const unavailableRefusal = (
  result: RecordValue,
  operationId: string,
): RuntimeRefusal | undefined => {
  const bare: UnavailableDiscoveryResult = { kind: 'operation-unavailable', operationId };
  if (isDeepStrictEqual(result, bare)) return { kind: 'unavailable', result };
  const scoped = ScopedOperationSchema.safeParse({
    operationId,
    availability: 'unavailable',
    restoringUnit: result.restoringUnit,
    blocker: result.blocker,
  });
  if (scoped.success) {
    const blocked: UnavailableDiscoveryResult = {
      ...bare,
      restoringUnit: scoped.data.restoringUnit,
      blocker: scoped.data.blocker,
    };
    if (isDeepStrictEqual(result, blocked)) return { kind: 'unavailable', result };
  }
  return undefined;
};

const refusalLines = (refusal: RuntimeRefusal): string[] => {
  switch (refusal.kind) {
    case 'rejected':
      return [
        `Rejected ${refusal.rejection.code}.`,
        ...refusal.rejection.fieldIssues.map(
          (issue) => `  ${issue.path.join('.')}: ${issue.message}`,
        ),
      ];
    case 'disclosure-failed':
      return [
        `Disclosure failed. Run: stendar diagnostics show ${posixWord(refusal.diagnosticReference)}`,
      ];
    case 'unavailable':
      return [];
  }
};

export type ContractResponse<Output> =
  | { readonly kind: 'parsed'; readonly output: Output }
  | { readonly kind: 'reported'; readonly exitCode: number };

export const contractResponse = <Output>(
  runtime: CuratedPresentation,
  response: unknown,
  contract: {
    readonly operationId: string;
    readonly output: {
      readonly safeParse: (
        value: unknown,
      ) => { readonly success: true; readonly data: Output } | { readonly success: false };
    };
  },
): ContractResponse<Output> => {
  const result = record(response);
  if (result === undefined || containsSecretField(result)) {
    return { kind: 'reported', exitCode: malformed(runtime) };
  }
  const parsed = contract.output.safeParse(result);
  if (parsed.success) return { kind: 'parsed', output: parsed.data };
  const refusal = runtimeRefusal(result, contract.operationId);
  if (refusal === undefined) return { kind: 'reported', exitCode: malformed(runtime) };
  output(runtime, refusal.result);
  for (const line of refusalLines(refusal)) runtime.afterOutput(`${line}\n`);
  return { kind: 'reported', exitCode: integrationExitCodes.rejection };
};

export const reportControlChangeAcceptance = (
  runtime: CuratedRuntime & CuratedPresentation,
  acceptance: ControlChangeAcceptance,
  report: {
    readonly subject: string;
    readonly pendingKind: string;
    readonly decided: (requestId: string) => RecordValue;
  },
): number => {
  if (acceptance.kind === 'pending') {
    output(runtime, { kind: report.pendingKind, requestId: acceptance.requestId });
    runtime.stderr.write(
      acceptance.reason === 'unassigned'
        ? `${report.subject} is pending. Configure a route with: stendar routes set global --primary self\n`
        : `${report.subject} is pending for the assigned human.\n`,
    );
    return 0;
  }
  if (acceptance.kind === 'malformed') return malformed(runtime);
  if (acceptance.kind === 'rejected') return refused(runtime, acceptance.result);
  if (acceptance.kind === 'refused-by-human') return acceptance.exitCode;
  if (acceptance.kind === 'refused-same-terms') {
    return declinedForActiveSameTerms(runtime, acceptance);
  }
  const decision = record(acceptance.decision);
  if (decision === undefined || decision.kind === 'malformed') return malformed(runtime);
  if (contractExitCode(acceptance.contract, decision) !== integrationExitCodes.success) {
    return refusedByContract(runtime, acceptance.contract, decision);
  }
  output(runtime, report.decided(acceptance.requestId));
  return 0;
};

export type IssuedCredentialDecision =
  | { readonly kind: 'issued'; readonly credentialId: string }
  | { readonly kind: 'refused'; readonly result: RecordValue }
  | { readonly kind: 'malformed' };

export const issuedCredentialDecision = (acceptance: {
  readonly contract: OutcomeContract;
  readonly decision: unknown;
}): IssuedCredentialDecision => {
  const decided = record(acceptance.decision);
  if (decided === undefined || decided.kind === 'malformed') return { kind: 'malformed' };
  const exitCode = contractExitCode(acceptance.contract, decided);
  if (exitCode === integrationExitCodes.protocolError) return { kind: 'malformed' };
  if (exitCode !== integrationExitCodes.success) return { kind: 'refused', result: decided };
  const credentialId = text(decided.credentialId);
  return credentialId === undefined || decided.outcome !== 'accepted'
    ? { kind: 'malformed' }
    : { kind: 'issued', credentialId };
};

type OperationDescribed = Extract<DescribeResult, { readonly kind: 'operation-described' }>;

export type UnavailableDiscoveryResult =
  | { readonly kind: 'operation-unavailable'; readonly operationId: string }
  | {
      readonly kind: 'operation-unavailable';
      readonly operationId: string;
      readonly restoringUnit: OperationDescribed['restoringUnit'];
      readonly blocker: OperationDescribed['blocker'];
    };

export const unavailableDiscoveryResult = (
  operationId: string,
  described: DescribeResult,
): UnavailableDiscoveryResult | undefined => {
  if (described.kind === 'operation-unavailable')
    return { kind: 'operation-unavailable', operationId };
  if (described.availability !== 'unavailable') return undefined;
  return {
    kind: 'operation-unavailable',
    operationId,
    restoringUnit: described.restoringUnit,
    blocker: described.blocker,
  };
};

export type SecretOutput =
  | { readonly kind: 'descriptor'; readonly fd: number }
  | { readonly kind: 'terminal' }
  | { readonly kind: 'unavailable' };

export type SecretSeparation =
  | { readonly kind: 'apart-from-standard-streams' }
  | { readonly kind: 'standard-streams-allowed' };

const standardStreams = [1, 2] as const;

export const secretOutputFor = (
  value: unknown,
  stderr: Writable,
  separation: SecretSeparation,
): SecretOutput => {
  if (value !== undefined) {
    const fd = descriptor(text(value));
    if (fd === undefined) throw new Error('--output-fd must be a file descriptor number.');
    if (
      separation.kind === 'apart-from-standard-streams' &&
      descriptorSharesAny(fd, standardStreams)
    ) {
      throw new Error(
        `--output-fd ${String(fd)} writes to stdout or stderr, where Stendar prints its result and messages. Give a descriptor of its own, such as 3 with 3>secret-file. Nothing was changed.`,
      );
    }
    if (!outputDescriptorWritable(fd)) {
      throw new Error(
        `--output-fd ${String(fd)} is not an open descriptor Stendar can write to. Nothing was changed.`,
      );
    }
    return { kind: 'descriptor', fd };
  }
  return isTerminalOutput(stderr) ? { kind: 'terminal' } : { kind: 'unavailable' };
};

export interface ShownSecret {
  readonly subject: TermsText;
  readonly keeping: TermsText;
  readonly secret: string;
}

const secretHeading = (
  shown: ShownSecret,
  destination: Exclude<SecretOutput, { readonly kind: 'unavailable' }>,
): TermsText =>
  joined(
    shown.subject,
    destination.kind === 'terminal'
      ? literal(' follows. ')
      : joined(literal(' was written to descriptor '), numeral(destination.fd), literal('. ')),
    shown.keeping,
  );

export const deliverSecret = (
  runtime: {
    readonly stderr: Writable;
    readonly writeDescriptor: (fd: number, text: string) => void;
  },
  shown: ShownSecret,
  secretOutput: SecretOutput,
): boolean => {
  switch (secretOutput.kind) {
    case 'unavailable':
      return false;
    case 'terminal':
      runtime.stderr.write(`${secretHeading(shown, secretOutput)}\n`);
      runtime.stderr.write(`${shown.secret}\n`);
      return true;
    case 'descriptor':
      try {
        runtime.writeDescriptor(secretOutput.fd, `${shown.secret}\n`);
      } catch {
        return false;
      }
      runtime.stderr.write(`${secretHeading(shown, secretOutput)}\n`);
      return true;
  }
};
