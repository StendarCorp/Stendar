import { describe, expect, it } from 'vitest';
import { ZodError } from 'zod';

import {
  assessAgentInterfacesActive,
  assessExchangeActiveWithoutBinding,
  assessMcpExchangePlanBindingUnknown,
  assessRetiredCommand,
  assessUnavailableFamilies,
} from '../src/scenarios/unavailable-capabilities.js';
import {
  assessCredentialAuditRecords,
  credentialEnrollmentResult,
  parseDescribedOperation,
  parseInvocationOutput,
  revocationPersistenceFailures,
  scopedCredentialAuditFailures,
} from '../src/scenarios/credential-revocation.js';
import {
  acceptedDecisionFailures,
  auditVerificationSucceeded,
  applyRejectionFailures,
  checkCredentialReceipt,
  rejectedDecisionFailures,
  requesterShownBeforeAccept,
  termsShownBeforeAccept,
  waitThroughHumanDecision,
} from '../src/scenarios/request-decision.js';
import { waitThroughDecision } from '../src/decision-wait.js';
import { waitThroughProposalApproval } from '../src/scenarios/proposal-decision.js';
import { forbiddenEvidenceMaterial } from '../src/evidence-redaction.js';
import type { CommandOutput } from '../src/product-command.js';
import { matching } from '../../../tests/matchers.js';

describe('verify-stendar composed scenarios', () => {
  it('accepts every family later units restore as unavailable until its restoring unit', () => {
    expect(
      assessUnavailableFamilies(
        [
          {
            operationId: 'workflow.run',
            availability: 'unavailable',
            restoringUnit: 'M6',
            blocker: null,
          },
          {
            operationId: 'wallet.custody',
            availability: 'unavailable',
            restoringUnit: 'M7',
            blocker: null,
          },
          {
            operationId: 'governance.review',
            availability: 'unavailable',
            restoringUnit: 'M15',
            blocker: null,
          },
        ],
        [
          { family: 'workflows', status: 'unavailable', restoringUnit: 'M6' },
          { family: 'wallets', status: 'unavailable', restoringUnit: 'M7' },
          { family: 'access-review', status: 'unavailable', restoringUnit: 'M15' },
          { family: 'holds', status: 'unavailable', restoringUnit: 'M15' },
          { family: 'evidence-export-requests', status: 'unavailable', restoringUnit: 'M15' },
        ],
      ),
    ).toEqual([]);
  });

  it('rejects workflows reporting M3 as not unavailable until M6', () => {
    expect(
      assessUnavailableFamilies(
        [
          {
            operationId: 'workflow.run',
            availability: 'unavailable',
            restoringUnit: 'M3',
            blocker: null,
          },
          {
            operationId: 'wallet.custody',
            availability: 'unavailable',
            restoringUnit: 'M7',
            blocker: null,
          },
          {
            operationId: 'governance.review',
            availability: 'unavailable',
            restoringUnit: 'M15',
            blocker: null,
          },
        ],
        [
          { family: 'workflows', status: 'unavailable', restoringUnit: 'M3' },
          { family: 'wallets', status: 'unavailable', restoringUnit: 'M7' },
          { family: 'access-review', status: 'unavailable', restoringUnit: 'M15' },
          { family: 'holds', status: 'unavailable', restoringUnit: 'M15' },
          { family: 'evidence-export-requests', status: 'unavailable', restoringUnit: 'M15' },
        ],
      ),
    ).toEqual(['workflows expected unavailable until M6']);
  });

  it('accepts lifecycle status reporting agent-interfaces active with no restoring unit', () => {
    expect(
      assessAgentInterfacesActive([
        { family: 'agent-interfaces', status: 'active', restoringUnit: null },
        { family: 'wallets', status: 'unavailable', restoringUnit: 'M7' },
      ]),
    ).toEqual([]);
  });

  it.each([
    [
      'reports it unavailable until M14',
      [{ family: 'agent-interfaces', status: 'unavailable', restoringUnit: 'M14' }],
    ],
    [
      'reports it active with a restoring unit',
      [{ family: 'agent-interfaces', status: 'active', restoringUnit: 'M14' }],
    ],
    ['omits it', [{ family: 'wallets', status: 'unavailable', restoringUnit: 'M7' }]],
  ])('rejects agent-interfaces as not active when lifecycle status %s', (_case, families) => {
    expect(assessAgentInterfacesActive(families)).toEqual([
      'agent-interfaces expected active with no restoring unit',
    ]);
  });

  it('accepts exchange planning available with no blocker and the exchange-execution family active with no restoring unit', () => {
    expect(
      assessExchangeActiveWithoutBinding(
        [
          {
            operationId: 'exchange.plan',
            availability: 'available',
            restoringUnit: null,
            blocker: null,
          },
        ],
        [{ family: 'exchange-execution', status: 'active', restoringUnit: null }],
      ),
    ).toEqual([]);
  });

  it.each([
    [
      'exchange.plan is unavailable until M5',
      {
        operationId: 'exchange.plan',
        availability: 'unavailable' as const,
        restoringUnit: 'M5',
        blocker: { code: 'CAPABILITY_UNAVAILABLE' },
      },
      { family: 'exchange-execution', status: 'active', restoringUnit: null },
    ],
    [
      'the exchange-execution family is unavailable until M5',
      {
        operationId: 'exchange.plan',
        availability: 'available' as const,
        restoringUnit: null,
        blocker: null,
      },
      { family: 'exchange-execution', status: 'unavailable', restoringUnit: 'M5' },
    ],
  ])('rejects exchange planning as not active when %s', (_case, operation, family) => {
    expect(assessExchangeActiveWithoutBinding([operation], [family])).toEqual([
      'exchange-execution expected active with no restoring unit',
    ]);
  });

  const retiredOutput = (status: number | null, result: unknown, stderr: string) => ({
    status,
    stdout: `${JSON.stringify({ requestId: 'req_1', result })}\n`,
    stderr: `${stderr}\n`,
  });

  it.each([
    [
      ['init'],
      { kind: 'retired' },
      retiredOutput(2, { kind: 'retired' }, 'stendar init was retired.'),
    ],
    [
      ['local', 'setup', 'secret-store', 'configure', '--mode', 'encrypted-file'],
      { kind: 'retired' },
      retiredOutput(
        2,
        { kind: 'retired' },
        'stendar local setup secret-store configure was retired.',
      ),
    ],
    [
      ['local', 'broker', 'list'],
      { kind: 'unavailable', restoringUnit: 'M5' },
      retiredOutput(
        2,
        { kind: 'unavailable', restoringUnit: 'M5' },
        'stendar local broker list is unavailable until M5.',
      ),
    ],
  ] as const)(
    'accepts %j when it exits non-zero with the expected retirement result and message',
    (command, result, output) => {
      expect(assessRetiredCommand({ command, result }, output)).toEqual([]);
    },
  );

  it.each([
    ['it exits zero', retiredOutput(0, { kind: 'retired' }, 'stendar init was retired.')],
    [
      'it still answers an unavailable result',
      retiredOutput(
        2,
        { kind: 'unavailable', restoringUnit: 'M15' },
        'stendar init is unavailable until M15.',
      ),
    ],
    [
      'stdout carries no result envelope',
      { status: 2, stdout: '', stderr: 'stendar init was retired.\n' },
    ],
    [
      'stderr does not say the command was retired',
      retiredOutput(2, { kind: 'retired' }, 'Initialize Stendar CLI config'),
    ],
  ])('rejects stendar init as a retired command when %s', (_case, output) => {
    expect(
      assessRetiredCommand({ command: ['init'], result: { kind: 'retired' } }, output),
    ).toEqual(['stendar init expected the retired result']);
  });

  it('rejects an unavailable command whose result names another restoring unit', () => {
    expect(
      assessRetiredCommand(
        {
          command: ['local', 'broker', 'list'],
          result: { kind: 'unavailable', restoringUnit: 'M5' },
        },
        retiredOutput(
          2,
          { kind: 'unavailable', restoringUnit: 'M6' },
          'stendar local broker list is unavailable until M6.',
        ),
      ),
    ).toEqual(['stendar local broker list expected unavailable until M5']);
  });

  const bindingUnknownMessage =
    'no execution binding with this ID is available; connect Coinbase with stendar connections add coinbase';

  it('accepts a stendar_exchange_plan call refused with the EXECUTION_BINDING_UNKNOWN blocker that names stendar connections add coinbase', () => {
    expect(
      assessMcpExchangePlanBindingUnknown({
        isError: true,
        structuredContent: {
          tool: 'stendar_exchange_plan',
          operation: 'exchange.plan',
          outcome: 'refused',
          result: {
            kind: 'blocked',
            blocker: { code: 'EXECUTION_BINDING_UNKNOWN', message: bindingUnknownMessage },
          },
          next: null,
        },
      }),
    ).toEqual([]);
  });

  it.each([
    ['no call was answered', undefined],
    [
      'the call planned an exchange',
      {
        isError: false,
        structuredContent: { outcome: 'succeeded', result: { kind: 'planned' }, next: null },
      },
    ],
    [
      'the plan was unavailable until M5',
      {
        isError: true,
        structuredContent: {
          outcome: 'unavailable',
          error: { code: 'CAPABILITY_UNAVAILABLE', retryable: false, restoringUnit: 'M5' },
        },
      },
    ],
    [
      'the unknown-binding blocker names no way to connect Coinbase',
      {
        isError: true,
        structuredContent: {
          outcome: 'refused',
          result: {
            kind: 'blocked',
            blocker: {
              code: 'EXECUTION_BINDING_UNKNOWN',
              message: 'no execution binding with this binding ID is available',
            },
          },
        },
      },
    ],
  ])('rejects a stendar_exchange_plan result when %s', (_case, call) => {
    expect(assessMcpExchangePlanBindingUnknown(call)).toEqual([
      matching.stringContaining(
        'stendar_exchange_plan expected the EXECUTION_BINDING_UNKNOWN blocker naming stendar connections add coinbase',
      ),
    ]);
  });

  it('detects private keys, credential-shaped values, custody handles and signed tokens even when they were not registered', () => {
    expect(forbiddenEvidenceMaterial('-----BEGIN PRIVATE KEY-----')).toBe('privateKey');
    expect(
      forbiddenEvidenceMaterial(
        'stendar_credential_credential_12345678901234567890_abcdefghijklmnopqrstuvwxyzABCDEFGH1',
      ),
    ).toBe('stendarSecret');
    for (const prefix of ['pcr', 'mcr', 'rcr']) {
      const handle = `${prefix}_${'0123456789abcdef'.repeat(2)}`;
      expect(forbiddenEvidenceMaterial(`{"handle":"${handle}"}`)).toBe('custodyHandle');
    }
    const token = [
      JSON.stringify({ alg: 'ES256', typ: 'JWT' }),
      JSON.stringify({ iss: 'cdp' }),
      'signature-bytes',
    ]
      .map((part) => Buffer.from(part).toString('base64url'))
      .join('.');
    expect(forbiddenEvidenceMaterial(`authorization: Bearer ${token}`)).toBe('signedToken');
    expect(forbiddenEvidenceMaterial('{"kind":"verified"}')).toBeUndefined();
  });

  it('extracts the described operation contract from a CLI envelope', () => {
    expect(
      parseDescribedOperation({
        requestId: 'request',
        result: {
          kind: 'operation-described',
          contract: {
            revision: 'operation-reference.v1',
            kind: 'operation-reference',
            operationId: 'identity.self.read',
            contractVersion: 1,
            inputDigest: 'a'.repeat(64),
            outputDigest: 'b'.repeat(64),
            contractDigest: 'c'.repeat(64),
          },
        },
      }),
    ).toMatchObject({ operationId: 'identity.self.read', contractVersion: 1 });
  });

  it('extracts the normalized invocation output from a CLI envelope', () => {
    expect(
      parseInvocationOutput({
        requestId: 'request',
        result: { kind: 'normalized-result', output: { kind: 'self' } },
      }),
    ).toEqual({ kind: 'self' });
  });

  it('requires enrollment, issuance, and revocation records in scoped credential audit output', () => {
    expect(
      assessCredentialAuditRecords(
        [
          { eventType: 'identity.human.enrolled', subjectCredentialIds: [] },
          {
            eventType: 'authority.issuance-secret.revealed',
            subjectCredentialIds: ['ncr_credential'],
          },
          {
            eventType: 'identity.credential.revoked',
            subjectCredentialIds: ['ncr_credential'],
          },
        ],
        'ncr_credential',
      ),
    ).toEqual([]);
    expect(
      assessCredentialAuditRecords(
        [
          { eventType: 'identity.human.enrolled', subjectCredentialIds: [] },
          {
            eventType: 'authority.control-change.decide',
            subjectCredentialIds: ['ncr_other'],
          },
        ],
        'ncr_credential',
      ),
    ).toEqual(['credential issuance record missing', 'credential revocation record missing']);
  });

  it('fails credential enrollment with the reported state when identity.enrollment.begin reports enrollment_pending', () => {
    expect(credentialEnrollmentResult({ payload: { kind: 'enrollment_pending' } })).toEqual({
      id: 'credential-enrollment',
      status: 'failed',
      detail: 'identity.enrollment.begin reported enrollment_pending',
    });
  });

  it('passes credential enrollment when identity.enrollment.begin reports initialized', () => {
    expect(credentialEnrollmentResult({ payload: { kind: 'initialized' } })).toEqual({
      id: 'credential-enrollment',
      status: 'passed',
    });
  });

  it('refuses an identity.enrollment.begin reply that carries no enrollment state', () => {
    expect(() => credentialEnrollmentResult({ payload: {} })).toThrow(ZodError);
  });

  it('fails restart persistence when revocation is removed', () => {
    expect(
      revocationPersistenceFailures({
        revoked: false,
        statusInitialized: true,
        postRestartUnauthenticated: false,
        auditVerified: true,
        auditRecordFailures: ['credential revocation record missing'],
      }),
    ).toEqual([
      'credential revocation record missing',
      'credential revocation missing',
      'post-restart credential invocation was authenticated',
    ]);
  });

  it('rejects an empty credential-scoped audit result', () => {
    expect(scopedCredentialAuditFailures([], 'ncr_credential')).toEqual([
      'credential audit read returned no records',
    ]);
  });

  it('requires an accepted request wait to change version and agent decisions to stay unknown', () => {
    expect(
      acceptedDecisionFailures({
        listed: false,
        unknownBeforeDecision: true,
        unknownAfterDecision: false,
        waitKind: 'record-unchanged',
        initialVersion: 1,
        waitedVersion: 1,
        terminalState: 'pending',
        terminalVersion: 1,
        addedScopeWorks: false,
        acceptExitCode: 1,
        termsShown: false,
        requesterShown: false,
      }),
    ).toEqual([
      'human request list did not contain the pending request',
      'agent decision after the human decision was not unknown',
      'wait did not report a changed record',
      'wait did not advance the request version',
      'request did not reach accepted terminal state at the waited version',
      'accepted scope was not available to the credential',
      'requests decide --accept exited 1',
      'the scope terms were not shown before the accept prompt',
      'the requesting agent was not named before the accept prompt',
    ]);
  });

  it('accepts the reordered agent decision check after a human acceptance', () => {
    expect(
      acceptedDecisionFailures({
        listed: true,
        unknownBeforeDecision: true,
        unknownAfterDecision: true,
        waitKind: 'record-changed',
        initialVersion: 1,
        waitedVersion: 2,
        terminalState: 'accepted',
        terminalVersion: 2,
        addedScopeWorks: true,
        acceptExitCode: 0,
        termsShown: true,
        requesterShown: true,
      }),
    ).toEqual([]);
  });

  it('accepts a wait that observes a version change before the terminal accepted version', () => {
    expect(
      acceptedDecisionFailures({
        listed: true,
        unknownBeforeDecision: true,
        unknownAfterDecision: true,
        waitKind: 'record-changed',
        initialVersion: 1,
        waitedVersion: 2,
        terminalState: 'accepted',
        terminalVersion: 3,
        addedScopeWorks: true,
        acceptExitCode: 0,
        termsShown: true,
        requesterShown: true,
      }),
    ).toEqual([]);
  });

  it('rejects a changed wait whose version did not advance from the captured version', () => {
    expect(
      acceptedDecisionFailures({
        listed: true,
        unknownBeforeDecision: true,
        unknownAfterDecision: true,
        waitKind: 'record-changed',
        initialVersion: 2,
        waitedVersion: 2,
        terminalState: 'accepted',
        terminalVersion: 2,
        addedScopeWorks: true,
        acceptExitCode: 0,
        termsShown: true,
        requesterShown: true,
      }),
    ).toEqual(['wait did not advance the request version']);
  });

  it('accepts a rejected request whose wait advances while retaining the accepted scope', () => {
    expect(
      rejectedDecisionFailures({
        waitKind: 'record-changed',
        initialVersion: 2,
        waitedVersion: 3,
        terminalState: 'rejected',
        terminalVersion: 3,
        priorScopeStillWorks: true,
      }),
    ).toEqual([]);
  });

  it('accepts a rejection wait that observes a version change before the terminal rejected version', () => {
    expect(
      rejectedDecisionFailures({
        waitKind: 'record-changed',
        initialVersion: 1,
        waitedVersion: 2,
        terminalState: 'rejected',
        terminalVersion: 3,
        priorScopeStillWorks: true,
      }),
    ).toEqual([]);
  });

  it('rejects a rejection result that neither advances nor retains the accepted scope', () => {
    expect(
      rejectedDecisionFailures({
        waitKind: 'record-unchanged',
        initialVersion: 1,
        waitedVersion: 1,
        terminalState: 'accepted',
        terminalVersion: 1,
        priorScopeStillWorks: false,
      }),
    ).toEqual([
      'rejection wait did not report a changed record',
      'rejection wait did not advance the request version',
      'request did not reach rejected terminal state at the waited version',
      'rejected scope change altered the credential scope',
    ]);
  });

  it('keeps failed accept invariants when the rejection path fails', () => {
    expect(
      applyRejectionFailures(
        [
          { id: 'request-creation', status: 'passed' },
          { id: 'agent-cannot-decide', status: 'passed' },
          {
            id: 'human-decides',
            status: 'failed',
            detail: 'request did not reach accepted terminal state at the waited version',
          },
          { id: 'wait-observes-decision', status: 'passed' },
          { id: 'scope-applied', status: 'passed' },
        ],
        ['rejected scope change create failed'],
      ),
    ).toEqual([
      { id: 'request-creation', status: 'passed' },
      { id: 'agent-cannot-decide', status: 'passed' },
      {
        id: 'human-decides',
        status: 'failed',
        detail: 'request did not reach accepted terminal state at the waited version',
      },
      {
        id: 'wait-observes-decision',
        status: 'failed',
        detail: 'rejected scope change create failed',
      },
      { id: 'scope-applied', status: 'failed', detail: 'rejected scope change create failed' },
    ]);
  });

  it('leaves accept results unchanged when rejection checks pass', () => {
    const results = [
      { id: 'request-creation', status: 'passed' as const },
      { id: 'agent-cannot-decide', status: 'passed' as const },
      { id: 'human-decides', status: 'passed' as const },
      { id: 'wait-observes-decision', status: 'passed' as const },
      { id: 'scope-applied', status: 'passed' as const },
    ];
    expect(applyRejectionFailures(results, [])).toEqual(results);
  });

  it('accepts only a verified audit result as successful scope evidence', () => {
    expect(
      auditVerificationSucceeded({
        status: 0,
        stdout: JSON.stringify({
          result: {
            kind: 'normalized-result',
            output: { kind: 'verified', ok: true, checkedRecords: 3 },
          },
        }),
        stderr: '',
      }),
    ).toBe(true);
    expect(
      auditVerificationSucceeded({
        status: 0,
        stdout: JSON.stringify({
          result: {
            kind: 'normalized-result',
            output: {
              kind: 'broken',
              ok: false,
              checkedRecords: 2,
              firstBreak: { recordId: 'audit-2' },
            },
          },
        }),
        stderr: '',
      }),
    ).toBe(false);
    expect(
      auditVerificationSucceeded({
        status: 0,
        stdout: JSON.stringify({
          result: {
            kind: 'normalized-result',
            output: { kind: 'verification-unavailable' },
          },
        }),
        stderr: '',
      }),
    ).toBe(false);
  });
});

const creationVersion = 1;

const commandOutput = (status: number, body: unknown): CommandOutput => ({
  status,
  stdout: JSON.stringify(body),
  stderr: '',
});

const waitOutput = (version: number, continuationAfterMs = 1_000): CommandOutput =>
  commandOutput(0, {
    requestId: 'wait-request',
    result:
      version > creationVersion
        ? { kind: 'record-changed', version: { value: version }, value: { state: 'rejected' } }
        : { kind: 'record-unchanged', version: { value: version }, continuationAfterMs },
  });

const decidedOutput = commandOutput(0, { kind: 'decided', outcome: 'rejected' });
const refusedDecideOutput = commandOutput(1, { kind: 'refused' });

const decisionRuntime = (options: { readonly holdPauses?: boolean } = {}) => {
  let version = creationVersion;
  let waitAttempts = 0;
  const pauses: number[] = [];
  const heldPauses: Array<() => void> = [];
  const pendingWaits: Array<{
    readonly answer: (output: CommandOutput) => void;
    readonly fail: (error: Error) => void;
  }> = [];
  let finishDecide: (output: CommandOutput) => void = () => undefined;
  let failDecide: (error: Error) => void = () => undefined;
  return {
    wait: () => {
      waitAttempts += 1;
      return new Promise<CommandOutput>((answer, fail) => {
        pendingWaits.push({ answer, fail });
      });
    },
    pause: (milliseconds: number) => {
      pauses.push(milliseconds);
      return options.holdPauses === true
        ? new Promise<void>((resolve) => {
            heldPauses.push(resolve);
          })
        : Promise.resolve();
    },
    elapsePauses: () => {
      for (const elapse of heldPauses.splice(0)) elapse();
    },
    pauses: () => [...pauses],
    decide: () =>
      new Promise<CommandOutput>((resolve, reject) => {
        finishDecide = resolve;
        failDecide = reject;
      }),
    answerWaits: (output?: CommandOutput) => {
      for (const wait of pendingWaits.splice(0)) wait.answer(output ?? waitOutput(version));
    },
    crashWaits: (error: Error) => {
      for (const wait of pendingWaits.splice(0)) wait.fail(error);
    },
    commitDecision: () => {
      version += 1;
      finishDecide(decidedOutput);
    },
    refuseDecision: () => finishDecide(refusedDecideOutput),
    crashDecision: (error: Error) => failDecide(error),
    waitAttempts: () => waitAttempts,
  };
};

const flush = () =>
  new Promise<void>((resolve) => {
    setImmediate(resolve);
  });

const track = <T>(promise: Promise<T>) => {
  let state:
    | { readonly kind: 'pending' }
    | { readonly kind: 'resolved'; readonly value: T }
    | { readonly kind: 'rejected'; readonly error: unknown } = { kind: 'pending' };
  promise.then(
    (value) => {
      state = { kind: 'resolved', value };
    },
    (error: unknown) => {
      state = { kind: 'rejected', error };
    },
  );
  return () => state;
};

describe('verify-stendar request-decision receipt reporting', () => {
  const pendingReceipt = { kind: 'pending' } as const;
  const receiptOutput = { status: 0, stdout: JSON.stringify(pendingReceipt), stderr: '' };
  const unavailable = () => {
    throw new Error('fixture I/O failed');
  };

  it.each([
    {
      action: 'reading the receipt',
      runCliResult: async () => unavailable(),
      writeEvidence: () => undefined,
      detail: 'requests receipt for the pending fixture could not read command output',
    },
    {
      action: 'retaining the receipt',
      runCliResult: async () => receiptOutput,
      writeEvidence: unavailable,
      detail: 'requests receipt for the pending fixture could not retain evidence',
    },
  ])('returns a receipt-specific failure when $action fails', async (failure) => {
    await expect(
      checkCredentialReceipt({
        context: {
          runCliResult: failure.runCliResult,
          writeEvidence: failure.writeEvidence,
          passphrase: '',
          daemonToken: '',
        },
        requestId: 'fixture-request',
        expected: pendingReceipt,
        credentialSecretSuffix: '',
      }),
    ).resolves.toBe(failure.detail);
  });
});

describe('verify-stendar request-decision human acceptance at a terminal', () => {
  const prompt = 'Accept this request? Type yes to continue: ';
  const terms =
    'Proposed credential scopes\r\nCredential: "ncr_1"\r\nScope: "audit:read"\r\nScope: "audit:verify"\r\n';

  it.each([
    [
      'the header and every scope appear before the accept prompt',
      `Login passphrase: ${terms}\r\n${prompt}yes`,
      true,
    ],
    ['the transcript has no scope terms', `Login passphrase: ${prompt}yes`, false],
    [
      'a scope row is missing',
      `Proposed credential scopes\r\nScope: "audit:read"\r\n${prompt}yes`,
      false,
    ],
    ['the scope terms appear only after the accept prompt', `${prompt}yes\r\n${terms}`, false],
    ['the transcript has no accept prompt', terms, false],
  ])('counts the terms as shown only when %s', (_case, transcript, shown) => {
    expect(termsShownBeforeAccept(transcript, ['audit:read', 'audit:verify'])).toBe(shown);
  });

  const requester = {
    kind: 'agent',
    id: 'nhp_4f0c2a9e7b13d58c6e21a0f9b7d4c3e2',
    name: 'Verifier scope requester',
  };
  const requesterRows =
    'Requested by: agent "Verifier scope requester"\r\nRequester ID: nhp_4f0c2a9e7b13d58c6e21a0f9b7d4c3e2\r\n';

  it.each([
    [
      'both requester rows appear before the accept prompt',
      `${requesterRows}${terms}\r\n${prompt}yes`,
      true,
    ],
    [
      'the agent is named without its registered name',
      `Requested by: agent\r\nRequester ID: nhp_4f0c2a9e7b13d58c6e21a0f9b7d4c3e2\r\n${prompt}yes`,
      false,
    ],
    [
      'another principal is named',
      `Requested by: agent "Verifier scope requester"\r\nRequester ID: nhp_0000\r\n${prompt}yes`,
      false,
    ],
    [
      'the ID shown is longer than the requester ID and only starts with it',
      `Requested by: agent "Verifier scope requester"\r\nRequester ID: nhp_4f0c2a9e7b13d58c6e21a0f9b7d4c3e2ff\r\n${prompt}yes`,
      false,
    ],
    [
      'the requester rows appear only after the accept prompt',
      `${prompt}yes\r\n${requesterRows}`,
      false,
    ],
    ['the transcript has no accept prompt', requesterRows, false],
  ])('counts the requester as named only when %s', (_case, transcript, shown) => {
    expect(requesterShownBeforeAccept(transcript, requester)).toBe(shown);
  });
});

describe('verify-stendar request-decision wait through a passphrase-gated decide', () => {
  it('reports the decision version when the first capped wait expires before a slow decide commits', async () => {
    const runtime = decisionRuntime();
    const outcome = track(waitThroughDecision(runtime));
    await flush();
    runtime.answerWaits();
    await flush();
    runtime.commitDecision();
    await flush();
    runtime.answerWaits();
    await flush();
    expect(outcome()).toEqual({
      kind: 'resolved',
      value: { waited: waitOutput(creationVersion + 1), decided: decidedOutput },
    });
  });

  it('keeps waiting through several capped waits that expire before a slower decide commits', async () => {
    const runtime = decisionRuntime();
    const outcome = track(waitThroughDecision(runtime));
    await flush();
    runtime.answerWaits();
    await flush();
    runtime.answerWaits();
    await flush();
    expect(outcome()).toEqual({ kind: 'pending' });
    runtime.commitDecision();
    await flush();
    runtime.answerWaits();
    await flush();
    expect(outcome()).toEqual({
      kind: 'resolved',
      value: { waited: waitOutput(creationVersion + 1), decided: decidedOutput },
    });
    expect(runtime.waitAttempts()).toBe(3);
  });

  it('stops after one wait started once a decide returns without committing and reports the creation version unchanged', async () => {
    const runtime = decisionRuntime();
    const outcome = track(waitThroughDecision(runtime));
    await flush();
    runtime.refuseDecision();
    await flush();
    runtime.answerWaits();
    await flush();
    runtime.answerWaits();
    await flush();
    expect(outcome()).toEqual({
      kind: 'resolved',
      value: { waited: waitOutput(creationVersion), decided: refusedDecideOutput },
    });
    expect(runtime.waitAttempts()).toBe(2);
  });

  it('stops after one wait started once the decide command fails and reports that failure', async () => {
    const runtime = decisionRuntime();
    const outcome = track(waitThroughDecision(runtime));
    const crash = new Error('decide command could not start');
    await flush();
    runtime.crashDecision(crash);
    await flush();
    runtime.answerWaits();
    await flush();
    runtime.answerWaits();
    await flush();
    expect(outcome()).toEqual({ kind: 'rejected', error: crash });
    expect(runtime.waitAttempts()).toBe(2);
  });

  it.each([
    ['exits non-zero', commandOutput(1, { kind: 'protocol-error' })],
    [
      'prints a result outside the wait contract',
      commandOutput(0, { result: { kind: 'record-maybe', version: { value: 2 } } }),
    ],
    ['prints output that is not JSON', { status: 0, stdout: 'not json', stderr: '' }],
    [
      'reports record-unchanged without a continuation delay',
      commandOutput(0, { result: { kind: 'record-unchanged', version: { value: 1 } } }),
    ],
  ])(
    'returns the wait for evidence without retrying, once the decide settles, when the wait command %s',
    async (_case, failedWait) => {
      const runtime = decisionRuntime();
      const outcome = track(waitThroughDecision(runtime));
      await flush();
      runtime.answerWaits(failedWait);
      await flush();
      expect(outcome()).toEqual({ kind: 'pending' });
      runtime.commitDecision();
      await flush();
      expect(outcome()).toEqual({
        kind: 'resolved',
        value: { waited: failedWait, decided: decidedOutput },
      });
      expect(runtime.waitAttempts()).toBe(1);
    },
  );

  it('reports a wait command that cannot run only after the decide settles', async () => {
    const runtime = decisionRuntime();
    const outcome = track(waitThroughDecision(runtime));
    const crash = new Error('wait command could not start');
    await flush();
    runtime.crashWaits(crash);
    await flush();
    expect(outcome()).toEqual({ kind: 'pending' });
    runtime.commitDecision();
    await flush();
    expect(outcome()).toEqual({ kind: 'rejected', error: crash });
    expect(runtime.waitAttempts()).toBe(1);
  });

  it('waits the continuation delay from an unchanged reply before re-issuing the wait', async () => {
    const runtime = decisionRuntime({ holdPauses: true });
    const outcome = track(waitThroughDecision(runtime));
    await flush();
    runtime.answerWaits();
    await flush();
    expect(runtime.pauses()).toEqual([1_000]);
    expect(runtime.waitAttempts()).toBe(1);
    runtime.commitDecision();
    runtime.elapsePauses();
    await flush();
    expect(runtime.waitAttempts()).toBe(2);
    runtime.answerWaits();
    await flush();
    expect(outcome()).toEqual({
      kind: 'resolved',
      value: { waited: waitOutput(creationVersion + 1), decided: decidedOutput },
    });
  });

  const humanContext = (
    calls: Array<Record<string, unknown>>,
    replies: readonly CommandOutput[],
  ) => ({
    passphrase: 'human passphrase',
    signal: new AbortController().signal,
    scratchRoot: '/scratch',
    startupNonce: 'startup-nonce',
    cli: { command: 'node', args: ['cli.js'] },
    runCliResult: async (args: readonly string[], input?: string) => {
      calls.push({ args, input });
      return replies[calls.length - 1] ?? commandOutput(1, {});
    },
    runTerminal: async (terminal: {
      readonly command: string;
      readonly args: readonly string[];
      readonly steps: readonly unknown[];
      readonly environment?: Readonly<Record<string, string>>;
    }) => {
      calls.push({ terminal });
      const reply = replies[calls.length - 1] ?? commandOutput(1, {});
      return { status: reply.status, stdout: reply.stdout, transcript: 'terminal transcript' };
    },
  });

  const pendingRequest = {
    id: 'request-1',
    requester: { principalKind: 'agent', principalId: 'nhp_4f0c2a9e7b13d58c6e21a0f9b7d4c3e2' },
    state: 'pending',
    recordVersion: creationVersion,
    revisionDigest: 'd'.repeat(64),
    assignment: null,
  } as const;

  const anchoredWait = {
    args: [
      'wait',
      'authority.control-change-request:request-1',
      '--after',
      String(creationVersion),
      '--for',
      '5s',
    ],
    input: 'agent secret\n',
  };

  const unchangedThenDecided = [
    commandOutput(0, {
      result: { kind: 'record-unchanged', version: { value: 1 }, continuationAfterMs: 0 },
    }),
    decidedOutput,
    waitOutput(creationVersion + 1),
  ];

  it('anchors every wait at the creation version and decides rejected with --reject on the passphrase', async () => {
    const calls: Array<Record<string, unknown>> = [];
    const result = await waitThroughHumanDecision({
      context: humanContext(calls, unchangedThenDecided),
      request: pendingRequest,
      secret: 'agent secret',
      outcome: 'rejected',
    });
    expect(calls).toEqual([
      anchoredWait,
      {
        args: ['requests', 'decide', 'request-1', '--reject', '--automation'],
        input: 'human passphrase\n',
      },
      anchoredWait,
    ]);
    expect(result).toEqual({
      waited: waitOutput(creationVersion + 1),
      decided: { kind: 'command', ...decidedOutput },
    });
  });

  it('anchors every wait at the creation version and accepts at a terminal, typing the passphrase and then yes', async () => {
    const calls: Array<Record<string, unknown>> = [];
    const result = await waitThroughHumanDecision({
      context: humanContext(calls, unchangedThenDecided),
      request: pendingRequest,
      secret: 'agent secret',
      outcome: 'accepted',
    });
    expect(calls).toEqual([
      anchoredWait,
      {
        terminal: {
          command: 'node',
          args: ['cli.js', 'requests', 'decide', 'request-1', '--accept'],
          environment: {
            STENDAR_LOCAL_RUNTIME_CONFIG_DIR: '/scratch/config',
            STENDAR_LOCAL_RUNTIME_STATE_DIR: '/scratch/state',
            STENDAR_LOCAL_RUNTIME_LOG_PATH: '/scratch/state/runtime.log',
            STENDAR_LOCAL_RUNTIME_STARTUP_NONCE: 'startup-nonce',
            STENDAR_LOCAL_RUNTIME_SECRET_STORE_FILE: '/scratch/state/secrets.enc.json',
            STENDAR_CLI_STATE_DIR: '/scratch/cli-state',
          },
          steps: [
            { prompt: 'Login passphrase: ', input: 'human passphrase', secret: true },
            {
              prompt: 'Accept this request? Type yes to continue: ',
              input: 'yes',
              secret: false,
            },
          ],
        },
      },
      anchoredWait,
    ]);
    expect(result).toEqual({
      waited: waitOutput(creationVersion + 1),
      decided: {
        kind: 'terminal',
        status: decidedOutput.status,
        stdout: decidedOutput.stdout,
        transcript: 'terminal transcript',
      },
    });
  });
});

const approvedBody = {
  kind: 'decided',
  outcome: 'approved_once',
  actionId: 'action-1',
  version: creationVersion + 1,
  state: 'scheduled',
};
const approvedOutput = commandOutput(0, approvedBody);

describe('verify-stendar proposal-decision approve wait through a terminal decide', () => {
  it('re-issues the agent wait from the creation version and reports the approval version when the approve at the terminal outlasts the first capped wait', async () => {
    const calls: Array<Record<string, unknown>> = [];
    let version = creationVersion;
    let firstWaitReplied: () => void = () => undefined;
    const approveMayCommit = new Promise<void>((resolve) => {
      firstWaitReplied = resolve;
    });
    const result = await waitThroughProposalApproval({
      context: {
        passphrase: 'human passphrase',
        signal: new AbortController().signal,
        scratchRoot: '/scratch',
        startupNonce: 'startup-nonce',
        cli: { command: 'node', args: ['cli.js'] },
        runCliResult: async (args, input) => {
          calls.push({ args, input });
          const reply = waitOutput(version, 0);
          firstWaitReplied();
          return reply;
        },
        runTerminal: async (terminal) => {
          calls.push({ terminal });
          await approveMayCommit;
          version += 1;
          return {
            status: approvedOutput.status,
            stdout: approvedOutput.stdout,
            transcript: 'terminal transcript',
          };
        },
      },
      record: { recordType: 'action', recordId: 'action-1' },
      afterVersion: creationVersion,
      actionId: 'action-1',
      secret: 'agent secret',
    });
    const wait = {
      args: ['wait', 'action:action-1', '--after', String(creationVersion), '--for', '15s'],
      input: 'agent secret\n',
    };
    expect(calls).toEqual([
      wait,
      {
        terminal: matching.objectContaining({
          command: 'node',
          args: ['cli.js', 'proposals', 'decide', 'action-1', '--approve'],
          pagePrompt: 'Press Enter to see more of the proposal, or type no to stop: ',
          steps: [
            matching.objectContaining({ input: 'human passphrase', secret: true }),
            {
              prompt: 'Approve this proposal? Type yes to continue: ',
              input: 'yes',
              secret: false,
            },
          ],
        }),
      },
      wait,
    ]);
    expect(result).toEqual({
      waited: waitOutput(creationVersion + 1),
      decided: {
        result: { status: 0, stdout: approvedOutput.stdout, stderr: 'terminal transcript' },
        output: approvedBody,
      },
    });
  });
});
