import {
  ClientProtocolError,
  ClientProtocolTransportUncertain,
  OUTCOME_UNKNOWN_PROTOCOL_CODES,
  type OutcomeUnknownProtocolCode,
} from '@stendar/client-protocol';
import { describe, expect, it } from 'vitest';
import { repeatAdvice } from '../../../scripts/lint/rerun-advice.ts';
import { InvocationOutcomeUnknown } from '../src/integration/outcome-unknown.js';
import { failureEnvelope } from './failure-envelope.js';
import { CONTROL_CHANGE_SAME_TERMS_OPERATION } from '@stendar/control/authority/control-changes';
import { requestedByAgent } from './request-requester-fixture.js';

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

const unreadStatus = 200;

export type UnreadAnswer = {
  readonly code: 'MALFORMED_RESPONSE' | 'VERSIONS_DIFFER';
  readonly status: typeof unreadStatus;
};

export const unreadAnswer = (code: UnreadAnswer['code']): UnreadAnswer => ({
  code,
  status: unreadStatus,
});

export type WithheldAnswer = {
  readonly code: 'OUTPUT_INVALID' | 'DISCLOSURE_FAILED' | 'A_CODE_OF_A_NEWER_DAEMON';
  readonly status: 'withheld';
};

export const withheldAnswer = (code: WithheldAnswer['code']): WithheldAnswer => ({
  code,
  status: 'withheld',
});

export type ReportedAnswer = LostAnswer | UnreadAnswer | WithheldAnswer;

export const lostAnswerStatement = (answer: ReportedAnswer, operationId: string): string => {
  if (answer.status === unreadStatus) {
    return `Stendar did not get a valid answer to ${operationId}, so the change may still complete.`;
  }
  return answer.code === 'CONNECTION_LOST'
    ? `The connection to the daemon was lost after Stendar sent ${operationId}, so the change may still complete.`
    : `The daemon answered ${answer.code} after it may have started ${operationId}, so the change may still complete.`;
};

export const timedOutAnswer: PostHandlerAnswer = {
  code: 'REQUEST_TIMEOUT',
  status: listenerStatus.REQUEST_TIMEOUT,
};

export type WriteIdentity = { readonly idempotencyKey: string } | undefined;

export type WriteFailure = (operationId: string, identity: WriteIdentity) => Error;

export type NextStep =
  | { readonly kind: 'told'; readonly text: string }
  | { readonly kind: 'created-request'; readonly requestId: string; readonly text: string }
  | { readonly kind: 'repeat'; readonly text: string };

export const told = (text: string): NextStep => ({ kind: 'told', text });

export const repeatedByDesign = (text: string): NextStep => ({ kind: 'repeat', text });

export const createdRequestTold = (requestId: string, text: string): NextStep => ({
  kind: 'created-request',
  requestId,
  text,
});

const notShownYet = (record: string, attempt: string): string =>
  `A list without the ${record} does not show that it failed, because Stendar cannot yet show that a lost ${attempt} never arrived.`;

export const lostRequest = (issuesCredential = false): NextStep =>
  told(
    `${issuesCredential ? 'This command sent no accept, so it issued no credential. ' : ''}It may have created a request that does not show yet. Check with: stendar requests list. If it shows a pending request for this change, accept or reject that request with: stendar requests decide <request-id> --accept or --reject, and accept only one request for the same change. Do not run the command again while this one may still complete: that creates a second request, and accepting both makes the change twice. ${notShownYet('request', 'request')}`,
  );

export const lostAction: NextStep = told(
  `It may have created an action that does not show yet. Check with: stendar actions list. A plan makes at most one action, so this proposal cannot place a second order for the same plan. Do not store a new plan for the same trade while this proposal may still complete: proposing that plan would be a second order. ${notShownYet('action', 'proposal')}`,
);

export const lostEnrollment: NextStep = told(
  `It may have created an enrollment request that does not show yet. Check with: stendar connections requests. If it shows a pending request that this command created just now, finish it with: stendar connections fulfill <request-id>. Do not run stendar connections add coinbase again while this one may still complete: that creates a second enrollment request. A request is fulfilled at most once. ${notShownYet('request', 'request')}`,
);

export const enrollmentRequest = (requestId: string, createdHere: boolean): NextStep =>
  createdRequestTold(
    requestId,
    `${createdHere ? `This command created enrollment request ${requestId}. Do not run stendar connections add coinbase again: that creates a second enrollment request. ` : ''}Check the request with: stendar connections requests. If request ${requestId} still waits for its key, finish it with: stendar connections fulfill ${requestId}. A request is fulfilled at most once.`,
  );

const recordedUnderKey = (operationId: string, idempotencyKey: string): string =>
  `Stendar also keeps a record of this change under its idempotency key: read it with: stendar operation-recover ${operationId} ${idempotencyKey} --login. An answer of record-unknown does not show that it failed.`;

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

const noSameTermsAnswer: Readonly<Record<string, unknown>> = {
  [CONTROL_CHANGE_SAME_TERMS_OPERATION]: { kind: 'previewed', sameTerms: null },
};

export const createdRequestAnswers: Readonly<Record<string, unknown>> = {
  'authority.control-change.create': {
    kind: 'accepted',
    sameTerms: null,
    request: {
      id: createdRequestId,
      recordVersion: 1,
      revisionDigest: 'd'.repeat(64),
      decisionEpoch: 1,
      requester: requestedByAgent,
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
  told(`Check whether it took effect with: ${command}.`);

export const lostAnswerError = (answer: LostAnswer): Error =>
  answer.code === 'CONNECTION_LOST'
    ? transportLostAfterWrite()
    : new ClientProtocolError({
        status: answer.status,
        code: answer.code,
        message: 'the request may have been handled before the daemon answered',
        origin: 'daemon',
      });

export const outcomeUnknownAt = (
  answer: LostAnswer,
  operationId: string,
  identity: WriteIdentity,
  recoverable: boolean,
): InvocationOutcomeUnknown =>
  new InvocationOutcomeUnknown({
    answer: lostAnswerError(answer),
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
    readonly answer: ReportedAnswer;
    readonly explanation?: string;
    readonly operationId: string;
    readonly idempotencyKey: string | null;
    readonly next: NextStep;
    readonly requestId?: string;
    readonly dispatchedRequestId?: string | undefined;
    readonly recoverable?: boolean;
  },
): void => {
  const { next, explanation } = expected;
  const requestId = next.kind === 'created-request' ? next.requestId : expected.requestId;
  const recorded =
    expected.recoverable === true && expected.idempotencyKey !== null
      ? recordedUnderKey(expected.operationId, expected.idempotencyKey)
      : undefined;
  expect(observed.exitCode).toBe(6);
  expect(JSON.parse(observed.stdout)).toEqual(
    failureEnvelope(
      {
        kind: 'outcome-unknown',
        code: expected.answer.code,
        operationId: expected.operationId,
        idempotencyKey: expected.idempotencyKey,
        ...(requestId === undefined ? {} : { requestId }),
      },
      expected.dispatchedRequestId,
    ),
  );
  expect(observed.stderr).toContain(
    [lostAnswerStatement(expected.answer, expected.operationId), explanation ?? [], next.text]
      .flat()
      .join(' '),
  );
  if (requestId !== undefined) expect(observed.stderr).toContain(requestId);
  if (recorded === undefined) expect(observed.stderr).not.toContain('stendar operation-recover');
  else expect(observed.stderr).toContain(recorded);
  expect(stendarPhrases(statementLine(observed.stderr))).toEqual(
    stendarPhrases(`${explanation ?? ''} ${next.text} ${recorded ?? ''}`),
  );
  expect(repeatAdvice(statementLine(observed.stderr))).toEqual(
    next.kind === 'repeat' ? repeatAdvice(next.text) : [],
  );
};

const statementStart =
  /The daemon answered |The connection to the daemon was lost after |Stendar did not get a valid answer to /u;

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
  const world = { ...noSameTermsAnswer, ...answers };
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
    if (!(operationId in world)) throw new Error(`unexpected operation ${operationId}`);
    return world[operationId];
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
  readonly dispatchedRequestId?: string;
}

const lifecycles = [
  { recoverable: false, lifecycle: 'no recovery record' },
  { recoverable: true, lifecycle: 'a recovery record under its key' },
] as const;

type Lifecycle = (typeof lifecycles)[number];

export const outcomeUnknownCases = <Row extends OutcomeUnknownRow>(
  rows: readonly Row[],
  runCommand: (row: Row, failWrite: WriteFailure) => Promise<ObservedWrite>,
  table: {
    readonly through: 'the-checked-client' | 'the-older-calls';
    readonly firstRow: 'proves-the-shared-report' | 'one-test-like-the-rest';
  },
): void => {
  const checked = table.through === 'the-checked-client';
  const reportsTheLostAnswer = (
    tableRows: readonly Row[],
    shown: {
      readonly lifecycles: readonly Lifecycle[];
      readonly answers: readonly PostHandlerAnswer[];
    },
  ): void => {
    describe.each(tableRows)('$command', (row) => {
      describe.each(shown.lifecycles)('when its change has $lifecycle', ({ recoverable }) => {
        it.each(shown.answers)(
          'sends its change once and reports a $status $code as outcome-unknown that may still complete, with how to check, no advice to repeat a change outside the repeats made by design, and exits 6',
          async (answer) => {
            const observed = await runCommand(row, (operationId, identity) =>
              checked
                ? lostAnswerError(answer)
                : outcomeUnknownAt(answer, operationId, identity, recoverable),
            );

            expect(observed.writeKeys).toHaveLength(1);
            expectOutcomeUnknown(observed, {
              answer,
              operationId: row.write,
              idempotencyKey: observed.writeKeys[0] ?? null,
              next: row.next,
              recoverable,
              dispatchedRequestId: observed.dispatchedRequestId,
              ...(row.requestId === undefined ? {} : { requestId: row.requestId }),
            });
          },
        );
      });
    });
  };

  const reportRows = table.firstRow === 'proves-the-shared-report' ? rows.slice(0, 1) : [];
  const recoverableLifecycles = lifecycles.filter((entry) => entry.recoverable);
  reportsTheLostAnswer(reportRows, {
    lifecycles: checked ? recoverableLifecycles : lifecycles,
    answers: postHandlerAnswers,
  });
  reportsTheLostAnswer(rows.slice(reportRows.length), {
    lifecycles: recoverableLifecycles,
    answers: postHandlerAnswers.slice(0, 1),
  });

  describe.each(reportRows)('$command', (row) => {
    it('keeps a 429 RATE_LIMITED refusal sent before any handler runs as command-failed PROTOCOL_ERROR', async () => {
      const observed = await runCommand(row, refusedBeforeHandler);

      expect(observed.writeKeys).toHaveLength(1);
      expect(observed.exitCode).toBe(3);
      expect(JSON.parse(observed.stdout)).toMatchObject(
        failureEnvelope(
          { kind: 'command-failed', code: 'PROTOCOL_ERROR' },
          observed.dispatchedRequestId,
        ),
      );
    });
  });
};
