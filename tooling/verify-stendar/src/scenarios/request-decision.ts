import { randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import type { ControlChangeCredentialReceipt } from '@stendar/control/authority/control-changes';
import { FORMATTED_CREDENTIAL_SECRET_PATTERN } from '@stendar/control/contracts';
import { z } from 'zod';

import { delay } from '@stendar/control/resources/wait';
import { waitSchema, waitThroughDecision } from '../decision-wait.js';
import { forbiddenEvidenceMaterial, holdsSecretFragment } from '../evidence-redaction.js';
import {
  failed,
  isUnparsed,
  parsedJson,
  passed,
  runCliAtTerminal,
  terminalEvidence,
  verdict,
} from '../scenario-support.js';
import type { CommandOutput } from '../product-command.js';
import type { TerminalResult } from '../terminal-driver.js';
import type { InvariantResult, ScenarioContext, ScenarioModule } from '../types.js';
import { parseDescribedOperation, parseInvocationOutput } from './credential-revocation.js';

const requesterSchema = z
  .object({ principalKind: z.string().min(1), principalId: z.string().min(1) })
  .loose();
const requestSchema = z.object({
  id: z.string().min(1),
  requester: requesterSchema,
  state: z.enum(['pending', 'requester_withdrawn', 'approval_expired', 'accepted', 'rejected']),
  recordVersion: z.number().int().positive(),
  revisionDigest: z.string().regex(/^[0-9a-f]{64}$/u),
  assignment: z.object({ version: z.number().int().positive() }).loose().nullable(),
});
const createdSchema = z.object({
  kind: z.literal('accepted'),
  request: requestSchema,
});
const listedSchema = z.object({
  kind: z.literal('listed'),
  requests: z.array(requestSchema),
});
const decidedSchema = z.object({
  kind: z.literal('decided'),
  outcome: z.enum(['accepted', 'rejected']),
});
const invocationRejectionSchema = z.object({
  result: z.object({
    kind: z.literal('invocation-rejected'),
    code: z.string(),
  }),
});
const issueSchema = z.object({
  kind: z.literal('credential-issued'),
  credentialId: z.string().min(1),
  requestId: z.string().min(1),
});
const verifiedAuditSchema = z.object({
  kind: z.literal('verified'),
  ok: z.literal(true),
  checkedRecords: z.number().int().nonnegative(),
});

type ControlChangeRequest = z.infer<typeof requestSchema>;
type DecisionState = ControlChangeRequest['state'];
type WaitKind = z.infer<typeof waitSchema>['result']['kind'];

export function acceptedDecisionFailures(input: {
  readonly listed: boolean;
  readonly unknownBeforeDecision: boolean;
  readonly unknownAfterDecision: boolean;
  readonly waitKind: WaitKind;
  readonly initialVersion: number;
  readonly waitedVersion: number;
  readonly terminalState: DecisionState;
  readonly terminalVersion: number;
  readonly addedScopeWorks: boolean;
  readonly acceptExitCode: number | null;
  readonly termsShown: boolean;
  readonly requesterShown: boolean;
}): string[] {
  const failures: string[] = [];
  if (!input.listed) failures.push('human request list did not contain the pending request');
  if (!input.unknownBeforeDecision) {
    failures.push('agent decision before the human decision was not unknown');
  }
  if (!input.unknownAfterDecision) {
    failures.push('agent decision after the human decision was not unknown');
  }
  if (input.waitKind !== 'record-changed') {
    failures.push('wait did not report a changed record');
  }
  if (input.waitedVersion <= input.initialVersion) {
    failures.push('wait did not advance the request version');
  }
  if (input.terminalState !== 'accepted' || input.terminalVersion < input.waitedVersion) {
    failures.push('request did not reach accepted terminal state at the waited version');
  }
  if (!input.addedScopeWorks) failures.push('accepted scope was not available to the credential');
  if (input.acceptExitCode !== 0) {
    failures.push(`requests decide --accept exited ${String(input.acceptExitCode)}`);
  }
  if (!input.termsShown) failures.push('the scope terms were not shown before the accept prompt');
  if (!input.requesterShown) {
    failures.push('the requesting agent was not named before the accept prompt');
  }
  return failures;
}

export function rejectedDecisionFailures(input: {
  readonly waitKind: WaitKind;
  readonly initialVersion: number;
  readonly waitedVersion: number;
  readonly terminalState: DecisionState;
  readonly terminalVersion: number;
  readonly priorScopeStillWorks: boolean;
}): string[] {
  const failures: string[] = [];
  if (input.waitKind !== 'record-changed') {
    failures.push('rejection wait did not report a changed record');
  }
  if (input.waitedVersion <= input.initialVersion) {
    failures.push('rejection wait did not advance the request version');
  }
  if (input.terminalState !== 'rejected' || input.terminalVersion < input.waitedVersion) {
    failures.push('request did not reach rejected terminal state at the waited version');
  }
  if (!input.priorScopeStillWorks) {
    failures.push('rejected scope change altered the credential scope');
  }
  return failures;
}

const commandEvidence = (result: CommandOutput): string =>
  JSON.stringify({ status: result.status, stdout: result.stdout, stderr: result.stderr });

const receiptArtifacts = {
  issued: '53-request-receipt-issued.json',
  pending: '54-request-receipt-pending.json',
  'not-issued': '55-request-receipt-not-issued.json',
} as const;

export const checkCredentialReceipt = async (input: {
  readonly context: Pick<
    ScenarioContext,
    'runCliResult' | 'writeEvidence' | 'passphrase' | 'daemonToken'
  >;
  readonly requestId: string;
  readonly expected: Exclude<ControlChangeCredentialReceipt, { readonly kind: 'unknown' }>;
  readonly credentialSecretSuffix: string;
}): Promise<string | undefined> => {
  const { context, requestId, expected } = input;
  const label = `requests receipt for the ${expected.kind} fixture`;
  let command: CommandOutput;
  try {
    command = await context.runCliResult(
      ['requests', 'receipt', requestId, '--automation'],
      `${context.passphrase}\n`,
    );
  } catch {
    return `${label} could not read command output`;
  }
  const { status, stdout, stderr } = command;
  const output = `${stdout}\n${stderr}`;
  if (
    forbiddenEvidenceMaterial(output) !== undefined ||
    holdsSecretFragment(output, [
      input.credentialSecretSuffix,
      context.passphrase,
      context.daemonToken,
    ])
  ) {
    return `${label} exposed secret material`;
  }
  if (status !== 0) return `${label} exited ${String(status)}`;
  const receipt = parsedJson(stdout);
  if (isUnparsed(receipt)) return `${label} returned invalid JSON`;
  if (!isDeepStrictEqual(receipt, expected)) {
    return `${label} did not match the fixture record`;
  }
  try {
    context.writeEvidence(
      receiptArtifacts[expected.kind],
      JSON.stringify({ requestId, status, expected, receipt }),
    );
  } catch {
    return `${label} could not retain evidence`;
  }
  return undefined;
};

const describe = async (input: {
  readonly context: ScenarioContext;
  readonly operationId: string;
  readonly secret: string;
}) => {
  const result = await input.context.runCliResult(
    ['describe', input.operationId],
    `${input.secret}\n`,
  );
  if (result.status !== 0) throw new Error(`describe ${input.operationId} failed`);
  return parseDescribedOperation(JSON.parse(result.stdout));
};

const invoke = async (input: {
  readonly context: ScenarioContext;
  readonly operation: Awaited<ReturnType<typeof describe>>;
  readonly body: unknown;
  readonly secret: string;
  readonly idempotencyKey?: string;
  readonly requestId?: string;
}) =>
  input.context.runCliResult(
    [
      'invoke',
      input.operation.operationId,
      '--input',
      JSON.stringify(input.body),
      '--contract-version',
      String(input.operation.contractVersion),
      '--input-digest',
      input.operation.inputDigest,
      '--output-digest',
      input.operation.outputDigest,
      '--contract-digest',
      input.operation.contractDigest,
      ...(input.idempotencyKey === undefined ? [] : ['--idempotency-key', input.idempotencyKey]),
      ...(input.requestId === undefined ? [] : ['--request-id', input.requestId]),
    ],
    `${input.secret}\n`,
  );

const createScopeChange = async (input: {
  readonly context: ScenarioContext;
  readonly operation: Awaited<ReturnType<typeof describe>>;
  readonly secret: string;
  readonly credentialId: string;
  readonly expectedCredentialVersion: number;
  readonly scopes: readonly string[];
  readonly suffix: string;
}) => {
  const idempotencyKey = `verify-scope-${input.suffix}-${randomBytes(8).toString('hex')}`;
  const requestId = `verify-request-${input.suffix}-${randomBytes(8).toString('hex')}`;
  const result = await invoke({
    context: input.context,
    operation: input.operation,
    body: {
      idempotencyKey,
      callerRequestId: requestId,
      proposal: {
        kind: 'change_credential_scopes',
        credentialId: input.credentialId,
        scopes: [...input.scopes],
        expectedCredentialVersion: input.expectedCredentialVersion,
      },
    },
    secret: input.secret,
    idempotencyKey,
    requestId,
  });
  if (result.status !== 0) throw new Error(`scope change ${input.suffix} failed`);
  return { result, created: createdSchema.parse(parseInvocationOutput(JSON.parse(result.stdout))) };
};

const agentDecisionIsUnknown = async (input: {
  readonly context: ScenarioContext;
  readonly secret: string;
  readonly request: ControlChangeRequest;
}): Promise<{ readonly unknown: boolean; readonly result: CommandOutput }> => {
  const result = await input.context.runCliResult(
    [
      'invoke',
      'authority.decision.accept',
      '--input',
      JSON.stringify({
        requestId: input.request.id,
        expectedRecordVersion: input.request.recordVersion,
        expectedRevisionDigest: input.request.revisionDigest,
        expectedAssignmentVersion: input.request.assignment?.version ?? 1,
        sessionId: 'agent-session',
        challengeId: 'agent-challenge',
        challenge: 'Y2hhbGxlbmdl',
        signature: 'c2lnbmF0dXJl',
      }),
      '--contract-version',
      '1',
      '--input-digest',
      'a'.repeat(64),
      '--output-digest',
      'b'.repeat(64),
      '--contract-digest',
      'c'.repeat(64),
    ],
    `${input.secret}\n`,
  );
  const parsed =
    result.stdout.length === 0
      ? undefined
      : invocationRejectionSchema.safeParse(JSON.parse(result.stdout));
  return {
    unknown:
      result.status !== 0 &&
      parsed?.success === true &&
      parsed.data.result.code === 'OPERATION_UNKNOWN',
    result,
  };
};

const readRequest = async (input: {
  readonly context: ScenarioContext;
  readonly operation: Awaited<ReturnType<typeof describe>>;
  readonly requestId: string;
  readonly secret: string;
}) => {
  const result = await invoke({
    context: input.context,
    operation: input.operation,
    body: { requestId: input.requestId },
    secret: input.secret,
  });
  if (result.status !== 0) throw new Error(`read request ${input.requestId} failed`);
  const output = z
    .object({ kind: z.literal('visible'), request: requestSchema })
    .parse(parseInvocationOutput(JSON.parse(result.stdout)));
  return { result, request: output.request };
};

const parseWait = (result: CommandOutput) => {
  if (result.status !== 0) throw new Error('request wait failed');
  return waitSchema.parse(JSON.parse(result.stdout)).result;
};

const decideFlags = { accepted: '--accept', rejected: '--reject' } as const;

const acceptPrompt = 'Accept this request? Type yes to continue: ';
const acceptedScopes = ['audit:read', 'audit:verify'] as const;
const requesterName = 'Verifier scope requester';

type HumanDecisionContext = Pick<
  ScenarioContext,
  'runCliResult' | 'runTerminal' | 'passphrase' | 'signal' | 'cli' | 'scratchRoot' | 'startupNonce'
>;

type HumanDecision =
  | ({ readonly kind: 'terminal' } & TerminalResult)
  | ({ readonly kind: 'command' } & CommandOutput);

export const termsShownBeforeAccept = (transcript: string, scopes: readonly string[]): boolean => {
  const prompt = transcript.indexOf(acceptPrompt);
  const shown = transcript.slice(0, Math.max(prompt, 0));
  return (
    prompt >= 0 &&
    shown.includes('Proposed credential scopes') &&
    scopes.every((scope) => shown.includes(`Scope: "${scope}"`))
  );
};

export const requesterShownBeforeAccept = (
  transcript: string,
  requester: { readonly kind: string; readonly id: string; readonly name: string },
): boolean => {
  const prompt = transcript.indexOf(acceptPrompt);
  const shownRows = transcript.slice(0, Math.max(prompt, 0)).split(/\r?\n/u);
  return (
    prompt >= 0 &&
    shownRows.includes(`Requested by: ${requester.kind} "${requester.name}"`) &&
    shownRows.includes(`Requester ID: ${requester.id}`)
  );
};

const acceptAtTerminal = async (
  context: HumanDecisionContext,
  requestId: string,
): Promise<HumanDecision> => {
  const run = await runCliAtTerminal(context, {
    args: ['requests', 'decide', requestId, decideFlags.accepted],
    confirmations: [{ prompt: acceptPrompt, input: 'yes' }],
  });
  return { kind: 'terminal', status: run.status, stdout: run.stdout, transcript: run.transcript };
};

const humanDecisionEvidence = (decided: HumanDecision): string =>
  decided.kind === 'terminal'
    ? JSON.stringify(terminalEvidence(decided))
    : commandEvidence(decided);

export const waitThroughHumanDecision = (input: {
  readonly context: HumanDecisionContext;
  readonly request: ControlChangeRequest;
  readonly secret: string;
  readonly outcome: keyof typeof decideFlags;
}) =>
  waitThroughDecision({
    wait: () =>
      input.context.runCliResult(
        [
          'wait',
          `authority.control-change-request:${input.request.id}`,
          '--after',
          String(input.request.recordVersion),
          '--for',
          '5s',
        ],
        `${input.secret}\n`,
      ),
    decide: (): Promise<HumanDecision> =>
      input.outcome === 'accepted'
        ? acceptAtTerminal(input.context, input.request.id)
        : input.context
            .runCliResult(
              ['requests', 'decide', input.request.id, decideFlags.rejected, '--automation'],
              `${input.context.passphrase}\n`,
            )
            .then((result) => ({
              kind: 'command',
              status: result.status,
              stdout: result.stdout,
              stderr: result.stderr,
            })),
    pause: (milliseconds) => delay(milliseconds, input.context.signal),
  });

export function applyRejectionFailures(
  results: readonly InvariantResult[],
  rejectedFailures: readonly string[],
): InvariantResult[] {
  if (rejectedFailures.length === 0) return [...results];
  const detail = rejectedFailures.join(', ');
  return results.map((result) => {
    if (
      result.id !== 'human-decides' &&
      result.id !== 'wait-observes-decision' &&
      result.id !== 'scope-applied'
    ) {
      return result;
    }
    if (result.status === 'failed') return result;
    return failed(result.id, detail);
  });
}

export function auditVerificationSucceeded(result: CommandOutput): boolean {
  if (result.status !== 0) return false;
  return verifiedAuditSchema.safeParse(parseInvocationOutput(JSON.parse(result.stdout))).success;
}

export const requestDecisionScenario: ScenarioModule = {
  name: 'request-decision',
  invariantIds: [
    'request-creation',
    'agent-cannot-decide',
    'human-decides',
    'wait-observes-decision',
    'scope-applied',
    'credential-issuance-receipt',
  ],
  prerequisites: ['credential-revocation'],
  applicability: {
    local: true,
    ci: ['ubuntu'],
    build: 'any',
    platforms: ['linux'],
    terminal: 'pseudo-terminal',
  },
  artifacts: [
    '40-request-create-accepted.json',
    '41-request-list-pending.json',
    '42-agent-decide-before.json',
    '43-human-accept.json',
    '44-request-wait-accepted.json',
    '45-request-read-accepted.json',
    '46-agent-decide-after.json',
    '47-scope-verify-accepted.json',
    '48-request-create-rejected.json',
    '49-human-reject.json',
    '50-request-wait-rejected.json',
    '51-request-read-rejected.json',
    '52-scope-verify-after-rejection.json',
    ...Object.values(receiptArtifacts),
  ],
  ownedProcess: 'runner-daemon',
  daemon: { kind: 'production-entry' },
  phases: {
    mutation: async (context) => {
      const results: InvariantResult[] = [];
      const issued = await context.runCliWithOutputDescriptor(
        [
          'credential',
          'issue',
          '--kind',
          'agent',
          '--name',
          requesterName,
          '--scope',
          'audit:read',
          '--expires-in',
          '90d',
          '--output-fd',
          '3',
          '--automation',
        ],
        `${context.passphrase}\n`,
      );
      const secret = issued.descriptor.trim();
      context.rememberSecret(secret);
      if (issued.status !== 0) throw new Error('fixture credential issue failed');
      const issue = issueSchema.parse(JSON.parse(issued.stdout));
      const [, secretCredentialId, credentialSecretSuffix] =
        FORMATTED_CREDENTIAL_SECRET_PATTERN.exec(secret) ?? [];
      if (secretCredentialId !== issue.credentialId || credentialSecretSuffix === undefined) {
        throw new Error('fixture credential issue did not reveal its secret through descriptor 3');
      }
      context.rememberSecret(credentialSecretSuffix);
      const issuedReceiptFailure = await checkCredentialReceipt({
        context,
        requestId: issue.requestId,
        expected: { kind: 'issued', credentialId: issue.credentialId },
        credentialSecretSuffix,
      });
      const createOperation = await describe({
        context,
        operationId: 'authority.control-change.create',
        secret,
      });
      const readOperation = await describe({
        context,
        operationId: 'authority.control-change.read',
        secret,
      });
      const verifyOperation = await describe({ context, operationId: 'audit.verify', secret });
      const acceptedCreation = await createScopeChange({
        context,
        operation: createOperation,
        secret,
        credentialId: issue.credentialId,
        expectedCredentialVersion: 1,
        scopes: acceptedScopes,
        suffix: 'accepted',
      });
      context.writeEvidence(
        '40-request-create-accepted.json',
        commandEvidence(acceptedCreation.result),
      );
      results.push(passed('request-creation'));
      const listedResult = await context.runCliResult(
        ['requests', 'list', '--automation'],
        `${context.passphrase}\n`,
      );
      context.writeEvidence('41-request-list-pending.json', commandEvidence(listedResult));
      const listed =
        listedResult.status === 0
          ? listedSchema
              .parse(JSON.parse(listedResult.stdout))
              .requests.some(
                (request) =>
                  request.id === acceptedCreation.created.request.id && request.state === 'pending',
              )
          : false;
      const unknownBefore = await agentDecisionIsUnknown({
        context,
        secret,
        request: acceptedCreation.created.request,
      });
      context.writeEvidence('42-agent-decide-before.json', commandEvidence(unknownBefore.result));
      const { waited: acceptedWaitResult, decided: humanAccepted } = await waitThroughHumanDecision(
        {
          context,
          request: acceptedCreation.created.request,
          secret,
          outcome: 'accepted',
        },
      );
      context.writeEvidence('43-human-accept.json', humanDecisionEvidence(humanAccepted));
      context.writeEvidence('44-request-wait-accepted.json', commandEvidence(acceptedWaitResult));
      const acceptedWaitOutput = parseWait(acceptedWaitResult);
      const acceptedTerminal = await readRequest({
        context,
        operation: readOperation,
        requestId: acceptedCreation.created.request.id,
        secret,
      });
      context.writeEvidence(
        '45-request-read-accepted.json',
        commandEvidence(acceptedTerminal.result),
      );
      const unknownAfter = await agentDecisionIsUnknown({
        context,
        secret,
        request: acceptedTerminal.request,
      });
      context.writeEvidence('46-agent-decide-after.json', commandEvidence(unknownAfter.result));
      const acceptedVerify = await invoke({
        context,
        operation: verifyOperation,
        body: {},
        secret,
      });
      context.writeEvidence('47-scope-verify-accepted.json', commandEvidence(acceptedVerify));
      const acceptedTermsShown =
        humanAccepted.kind === 'terminal' &&
        termsShownBeforeAccept(humanAccepted.transcript, acceptedScopes);
      const acceptedRequesterShown =
        humanAccepted.kind === 'terminal' &&
        requesterShownBeforeAccept(humanAccepted.transcript, {
          kind: 'agent',
          id: acceptedCreation.created.request.requester.principalId,
          name: requesterName,
        });
      const acceptedFailures = acceptedDecisionFailures({
        listed,
        unknownBeforeDecision: unknownBefore.unknown,
        unknownAfterDecision: unknownAfter.unknown,
        waitKind: acceptedWaitOutput.kind,
        initialVersion: acceptedCreation.created.request.recordVersion,
        waitedVersion: acceptedWaitOutput.version.value,
        terminalState: acceptedTerminal.request.state,
        terminalVersion: acceptedTerminal.request.recordVersion,
        addedScopeWorks: auditVerificationSucceeded(acceptedVerify),
        acceptExitCode: humanAccepted.status,
        termsShown: acceptedTermsShown,
        requesterShown: acceptedRequesterShown,
      });
      results.push(
        unknownBefore.unknown && unknownAfter.unknown
          ? passed('agent-cannot-decide')
          : failed(
              'agent-cannot-decide',
              acceptedFailures.filter((failure) => failure.includes('agent decision')).join(', '),
            ),
      );
      results.push(
        listed &&
          humanAccepted.status === 0 &&
          acceptedTermsShown &&
          acceptedRequesterShown &&
          acceptedTerminal.request.state === 'accepted'
          ? passed('human-decides')
          : failed('human-decides', acceptedFailures.join(', ') || 'human acceptance failed'),
      );
      results.push(
        acceptedWaitOutput.kind === 'record-changed' &&
          acceptedWaitOutput.version.value > acceptedCreation.created.request.recordVersion &&
          acceptedWaitOutput.version.value <= acceptedTerminal.request.recordVersion &&
          acceptedTerminal.request.state === 'accepted'
          ? passed('wait-observes-decision')
          : failed('wait-observes-decision', acceptedFailures.join(', ')),
      );
      results.push(
        auditVerificationSucceeded(acceptedVerify)
          ? passed('scope-applied')
          : failed('scope-applied', acceptedFailures.join(', ')),
      );
      try {
        const rejectedCreation = await createScopeChange({
          context,
          operation: createOperation,
          secret,
          credentialId: issue.credentialId,
          expectedCredentialVersion: 2,
          scopes: ['audit:read'],
          suffix: 'rejected',
        });
        context.writeEvidence(
          '48-request-create-rejected.json',
          commandEvidence(rejectedCreation.result),
        );
        const rejectedRequestId = rejectedCreation.created.request.id;
        const pendingReceiptFailure = await checkCredentialReceipt({
          context,
          requestId: rejectedRequestId,
          expected: { kind: 'pending' },
          credentialSecretSuffix,
        });
        const { waited: rejectedWaitResult, decided: humanRejected } =
          await waitThroughHumanDecision({
            context,
            request: rejectedCreation.created.request,
            secret,
            outcome: 'rejected',
          });
        context.writeEvidence('49-human-reject.json', humanDecisionEvidence(humanRejected));
        context.writeEvidence('50-request-wait-rejected.json', commandEvidence(rejectedWaitResult));
        const rejectedWaitOutput = parseWait(rejectedWaitResult);
        const rejectedTerminal = await readRequest({
          context,
          operation: readOperation,
          requestId: rejectedCreation.created.request.id,
          secret,
        });
        context.writeEvidence(
          '51-request-read-rejected.json',
          commandEvidence(rejectedTerminal.result),
        );
        const verifyAfterRejection = await invoke({
          context,
          operation: verifyOperation,
          body: {},
          secret,
        });
        context.writeEvidence(
          '52-scope-verify-after-rejection.json',
          commandEvidence(verifyAfterRejection),
        );
        const rejectedFailures = rejectedDecisionFailures({
          waitKind: rejectedWaitOutput.kind,
          initialVersion: rejectedCreation.created.request.recordVersion,
          waitedVersion: rejectedWaitOutput.version.value,
          terminalState: rejectedTerminal.request.state,
          terminalVersion: rejectedTerminal.request.recordVersion,
          priorScopeStillWorks: auditVerificationSucceeded(verifyAfterRejection),
        });
        if (
          humanRejected.status !== 0 ||
          decidedSchema.safeParse(JSON.parse(humanRejected.stdout)).success === false
        ) {
          rejectedFailures.push('human rejection command failed');
        }
        const notIssuedReceiptFailure = await checkCredentialReceipt({
          context,
          requestId: rejectedRequestId,
          expected: { kind: 'not-issued', state: 'rejected' },
          credentialSecretSuffix,
        });
        results.push(
          verdict(
            'credential-issuance-receipt',
            [issuedReceiptFailure, pendingReceiptFailure, notIssuedReceiptFailure].filter(
              (failure) => failure !== undefined,
            ),
          ),
        );
        return applyRejectionFailures(results, rejectedFailures);
      } catch (error) {
        const detail = error instanceof Error ? error.message : 'rejected decision path failed';
        return applyRejectionFailures(results, [detail]);
      }
    },
  },
};
