import {
  ClientProtocolError,
  ClientProtocolTransportUncertain,
  OUTCOME_UNKNOWN_PROTOCOL_CODES,
  type OutcomeUnknownProtocolCode,
} from '@stendar/client-protocol';
import { describe, expect, it } from 'vitest';
import { InvocationOutcomeUnknown } from '../src/integration/outcome-unknown.js';
import { failureEnvelope } from './failure-envelope.js';

const listenerStatus = {
  MALFORMED_RESPONSE: 500,
  REQUEST_TIMEOUT: 503,
} as const satisfies Record<OutcomeUnknownProtocolCode, number>;

export const postHandlerAnswers = OUTCOME_UNKNOWN_PROTOCOL_CODES.map((code) => ({
  code,
  status: listenerStatus[code],
}));

export type PostHandlerAnswer = (typeof postHandlerAnswers)[number];

export const connectionLostAnswer = { code: 'CONNECTION_LOST', status: 0 } as const;

export type LostAnswer = PostHandlerAnswer | typeof connectionLostAnswer;

export const lostAnswers: readonly LostAnswer[] = [...postHandlerAnswers, connectionLostAnswer];

export const transportLostAfterWrite = (): ClientProtocolTransportUncertain =>
  new ClientProtocolTransportUncertain({
    reason: 'reset',
    cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }),
  });

export const lostAnswerStatement = (answer: LostAnswer, operationId: string): string =>
  answer.code === 'CONNECTION_LOST'
    ? `The connection to the daemon was lost after Stendar sent ${operationId}, so the change may still complete.`
    : `The daemon answered ${answer.code} after it may have started ${operationId}, so the change may still complete.`;

export const timedOutAnswer: PostHandlerAnswer = {
  code: 'REQUEST_TIMEOUT',
  status: listenerStatus.REQUEST_TIMEOUT,
};

export type WriteIdentity = { readonly idempotencyKey: string } | undefined;

export type WriteFailure = (operationId: string, identity: WriteIdentity) => Error;

export type NextStep =
  | { readonly kind: 'operation-recover' }
  | { readonly kind: 'told'; readonly text: string }
  | { readonly kind: 'created-request'; readonly requestId: string; readonly text: string };

export const operationRecover: NextStep = { kind: 'operation-recover' };

export const told = (text: string): NextStep => ({ kind: 'told', text });

export const createdRequestTold = (requestId: string, text: string): NextStep => ({
  kind: 'created-request',
  requestId,
  text,
});

export const decideCreatedRequest = (requestId: string, also?: string): NextStep =>
  createdRequestTold(
    requestId,
    `This command created request ${requestId}. Do not run the command again: that creates a second request, and accepting both makes the change twice. The change can still complete for up to 2 minutes, while the decision challenge for this request lives. Check the request with: stendar requests show ${requestId}. If it is still pending, accept it with: stendar requests decide ${requestId} --accept. A request is accepted at most once.${also === undefined ? '' : ` ${also}`}`,
  );

export const credentialReceiptSteps = (requestId: string): string =>
  `Read the exact ID of that credential with: stendar requests receipt ${requestId}. If it says issued, revoke that credential with: stendar credential revoke <credential-id>. While it says pending, revoke nothing.`;

export const credentialReceiptCheck = (requestId: string): string =>
  `If request ${requestId} issued a credential, this command did not print its secret, and that secret cannot be shown again. ${credentialReceiptSteps(requestId)}`;

export const createdRequestId = `ccr_${'d'.repeat(32)}`;

export const createdRequestAnswers: Readonly<Record<string, unknown>> = {
  'authority.control-change.create': {
    kind: 'accepted',
    request: {
      id: createdRequestId,
      recordVersion: 1,
      revisionDigest: 'd'.repeat(64),
      decisionEpoch: 1,
      assignment: { version: 1, assignedHumanId: 'human-1', humanAuthorityEpoch: 1 },
    },
  },
  'authority.decision.begin': {
    kind: 'begun',
    challengeId: 'challenge-created',
    challenge: 'Y2hhbGxlbmdl',
    prompt: { requestVersion: 1, revisionDigest: 'd'.repeat(64), route: { assignmentVersion: 1 } },
  },
};

export const createdRequestBeginAnswers: Readonly<Record<string, unknown>> = {
  'authority.control-change.create': createdRequestAnswers['authority.control-change.create'],
};

export const checkWith = (command: string): NextStep =>
  told(`Check whether it took effect with: ${command}. Run the command again only if it did not.`);

export const outcomeUnknownAt = (
  answer: LostAnswer,
  operationId: string,
  identity: WriteIdentity,
  recoverable: boolean,
): InvocationOutcomeUnknown =>
  new InvocationOutcomeUnknown({
    answer:
      answer.code === 'CONNECTION_LOST'
        ? transportLostAfterWrite()
        : new ClientProtocolError({
            status: answer.status,
            code: answer.code,
            message: 'the request may have been handled before the daemon answered',
            origin: 'daemon',
          }),
    operationId,
    idempotencyKey: identity?.idempotencyKey,
    recoverable,
  });

export const refusedBeforeHandler = (): ClientProtocolError =>
  new ClientProtocolError({
    status: 429,
    code: 'RATE_LIMITED',
    message: 'request rate limit exceeded',
  });

export interface ObservedCommand {
  readonly exitCode?: number | undefined;
  readonly stdout: string;
  readonly stderr: string;
}

export const expectOutcomeUnknown = (
  observed: ObservedCommand,
  expected: {
    readonly answer: LostAnswer;
    readonly operationId: string;
    readonly idempotencyKey: string | null;
    readonly next: NextStep;
    readonly requestId?: string;
  },
): void => {
  const { next } = expected;
  const requestId = next.kind === 'created-request' ? next.requestId : expected.requestId;
  expect(observed.exitCode).toBe(6);
  expect(JSON.parse(observed.stdout)).toEqual(
    failureEnvelope({
      kind: 'outcome-unknown',
      code: expected.answer.code,
      operationId: expected.operationId,
      idempotencyKey: expected.idempotencyKey,
      ...(requestId === undefined ? {} : { requestId }),
    }),
  );
  expect(observed.stderr).toContain(lostAnswerStatement(expected.answer, expected.operationId));
  if (requestId !== undefined) expect(observed.stderr).toContain(requestId);
  switch (next.kind) {
    case 'operation-recover':
      expect(observed.stderr).toContain(
        `Check it with: stendar operation-recover ${expected.operationId} ${expected.idempotencyKey ?? ''} --login. Run the command again only if it did not take effect.`,
      );
      return;
    case 'told':
      expect(observed.stderr).toContain(next.text);
      expect(stendarPhrases(statementLine(observed.stderr))).toEqual(stendarPhrases(next.text));
      return;
    case 'created-request':
      expect(observed.stderr).toContain(next.text);
      expect(observed.stderr).not.toContain('Run the command again only if');
      expect(stendarPhrases(statementLine(observed.stderr))).toEqual(stendarPhrases(next.text));
      return;
  }
};

const statementStart = /The daemon answered |The connection to the daemon was lost after /u;

const statementLine = (stderr: string): string => {
  const line = stderr.split('\n').find((text) => statementStart.test(text)) ?? '';
  return line.slice(line.search(statementStart));
};

const stendarPhrases = (text: string): readonly string[] =>
  [...new Set(text.match(/\bstendar(?: [a-z][a-z-]*)+/gu) ?? [])].toSorted();

export const failingAt = (
  writeOperationId: string,
  answers: Readonly<Record<string, unknown>>,
  failure: WriteFailure,
) => {
  const writeKeys: (string | undefined)[] = [];
  const invoke = async (
    operationId: string,
    _input?: unknown,
    identity?: { readonly idempotencyKey: string; readonly callerRequestId: string },
  ): Promise<unknown> => {
    if (operationId === writeOperationId) {
      writeKeys.push(identity?.idempotencyKey);
      throw failure(operationId, identity);
    }
    if (!(operationId in answers)) throw new Error(`unexpected operation ${operationId}`);
    return answers[operationId];
  };
  return { invoke, writeKeys };
};

export interface OutcomeUnknownRow {
  readonly command: string;
  readonly write: string;
  readonly next: NextStep;
  readonly requestId?: string;
}

export interface ObservedWrite extends ObservedCommand {
  readonly writeKeys: readonly (string | undefined)[];
}

export const outcomeUnknownCases = <Row extends OutcomeUnknownRow>(
  rows: readonly Row[],
  runCommand: (row: Row, failWrite: WriteFailure) => Promise<ObservedWrite>,
  attempts: 1 | 2 = 1,
): void => {
  describe.each(rows)('$command', (row) => {
    it.each(postHandlerAnswers)(
      attempts === 1
        ? 'reports a $status $code on its change as outcome-unknown that may still complete, with how to check and no other command named, and exits 6'
        : 'retries its change once with the same identity, then reports a second $status $code as outcome-unknown that may still complete, with how to check and no other command named, and exits 6',
      async (answer) => {
        const observed = await runCommand(row, (operationId, identity) =>
          outcomeUnknownAt(answer, operationId, identity, row.next.kind === 'operation-recover'),
        );

        expect(observed.writeKeys).toHaveLength(attempts);
        expect(new Set(observed.writeKeys).size).toBe(1);
        expectOutcomeUnknown(observed, {
          answer,
          operationId: row.write,
          idempotencyKey: observed.writeKeys[0] ?? null,
          next: row.next,
          ...(row.requestId === undefined ? {} : { requestId: row.requestId }),
        });
      },
    );

    it('keeps a 429 RATE_LIMITED refusal sent before any handler runs as command-failed PROTOCOL_ERROR', async () => {
      const observed = await runCommand(row, refusedBeforeHandler);

      expect(observed.writeKeys).toHaveLength(attempts);
      expect(observed.exitCode).toBe(3);
      expect(JSON.parse(observed.stdout)).toEqual(
        failureEnvelope({ kind: 'command-failed', code: 'PROTOCOL_ERROR' }),
      );
    });
  });
};
