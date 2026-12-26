import { ClientProtocolError } from '@stendar/client-protocol';
import { describe, expect, it } from 'vitest';
import {
  InvocationOutcomeUnknown,
  failedAfterChangeStatement,
  outcomeUnknownStatement,
  type LostAnswerAdvice,
} from '../src/integration/outcome-unknown.js';
import { repeatAdvice } from '../../../scripts/lint/rerun-advice.ts';

const requestId = `ccr_${'a'.repeat(32)}`;

const everyAdvice = {
  'check-state': [{ kind: 'check-state', check: 'stendar emergency list' }],
  'lost-request': [
    { kind: 'lost-request', issuesCredential: false },
    { kind: 'lost-request', issuesCredential: true },
  ],
  'lost-action': [{ kind: 'lost-action' }],
  'lost-enrollment': [{ kind: 'lost-enrollment' }],
  'created-request': [
    { kind: 'created-request', requestId, accepting: true },
    { kind: 'created-request', requestId, accepting: false },
  ],
  'enrollment-request': [
    { kind: 'enrollment-request', requestId, createdHere: true },
    { kind: 'enrollment-request', requestId, createdHere: false },
  ],
  'stored-plan': [{ kind: 'stored-plan' }],
  'raw-operation': [{ kind: 'raw-operation', operationId: 'fixture.account.change' }],
  'unnamed-state': [{ kind: 'unnamed-state' }],
  'revoke-if-listed': [{ kind: 'revoke-if-listed', credentialId: 'cred_fixture' }],
  'association-offer': [{ kind: 'association-offer', credentialId: 'cred_fixture' }],
  'owner-confirmation': [{ kind: 'owner-confirmation', confirmationId: `oco_${'a'.repeat(32)}` }],
  'issued-credential': [{ kind: 'issued-credential', credentialId: 'cred_fixture' }],
  'agent-credential': [
    { kind: 'agent-credential', rerun: 'stendar mcp setup codex', stage: { kind: 'lost-create' } },
    {
      kind: 'agent-credential',
      rerun: 'stendar mcp setup codex',
      stage: { kind: 'created', requestId },
    },
    {
      kind: 'agent-credential',
      rerun: 'stendar mcp setup codex',
      stage: { kind: 'failed-after-create', requestId },
    },
    {
      kind: 'agent-credential',
      rerun: 'stendar mcp setup codex',
      stage: { kind: 'accepting', requestId },
    },
  ],
  repeat: [
    { kind: 'repeat', command: 'recovery-codes-replace' },
    { kind: 'repeat', command: 'audit-export' },
    { kind: 'repeat', command: 'emergency-self-stop' },
  ],
  'pinned-recovery-code-set': [
    { kind: 'pinned-recovery-code-set', setId: `rcs_${'c'.repeat(32)}`, version: 2 },
  ],
  setup: [
    { kind: 'setup', setup: 'stendar setup', recoveryCodesCreated: false },
    { kind: 'setup', setup: 'stendar setup', recoveryCodesCreated: true },
  ],
  'recovery-attempt': [
    { kind: 'recovery-attempt', human: 'human-1', attemptId: 'attempt-1', keptKey: true },
    { kind: 'recovery-attempt', human: 'human-1', attemptId: 'attempt-1', keptKey: false },
  ],
} as const satisfies { readonly [K in LostAnswerAdvice['kind']]: readonly LostAnswerAdvice[] };

const repeatedByDesign: ReadonlySet<LostAnswerAdvice['kind']> = new Set([
  'repeat',
  'setup',
  'recovery-attempt',
]);

const lost = (recoverable: boolean) =>
  new InvocationOutcomeUnknown({
    answer: new ClientProtocolError({
      status: 503,
      code: 'REQUEST_TIMEOUT',
      message: 'the daemon did not answer in time',
      origin: 'daemon',
    }),
    operationId: 'fixture.account.change',
    idempotencyKey: 'key-1',
    recoverable,
  });

const statements = Object.values(everyAdvice)
  .flat()
  .flatMap((advice) =>
    [false, true].map((recoverable) => ({
      advice,
      record: recoverable ? 'a recovery record under its key' : 'no recovery record',
      statement: outcomeUnknownStatement(lost(recoverable), { advice }),
    })),
  );

describe('lost-answer advice of every kind', () => {
  it.each(statements.filter(({ advice }) => !repeatedByDesign.has(advice.kind)))(
    'advises no repeat of the change for $advice.kind advice when the change has $record',
    ({ statement }) => {
      expect(repeatAdvice(statement)).toEqual([]);
    },
  );

  it.each(statements.filter(({ advice }) => repeatedByDesign.has(advice.kind)))(
    'advises running the command again for $advice.kind advice, which only commands whose second run cannot make the change twice use when the change has $record',
    ({ statement }) => {
      expect(repeatAdvice(statement).length).toBeGreaterThan(0);
    },
  );

  it('after a lost unrestricted offer, names where the owner finds it while it waits and once the agent accepted it, how to page to the accepted one, and how each ends', () => {
    const statement = outcomeUnknownStatement(lost(true), {
      advice: { kind: 'association-offer', credentialId: 'ncr_fixture' },
    });

    expect(statement).toContain('stendar owner associations offers list --credential ncr_fixture');
    expect(statement).toContain('stendar owner associations offers withdraw --offer <offer-id>');
    expect(statement).toContain(
      'stendar owner associations list, as the association with credentialId ncr_fixture, access unrestricted and state active',
    );
    expect(statement).toContain('stendar owner associations list --cursor <cursor>');
    expect(statement).toContain('stendar owner associations revoke --association <association-id>');
    expect(repeatAdvice(statement)).toEqual([]);
  });

  it('after a later step fails once setup created its credential request, names the request, how to reject it, and its receipt, and never says that no accept was sent', () => {
    const statement = failedAfterChangeStatement({
      advice: {
        kind: 'agent-credential',
        rerun: 'stendar mcp setup codex',
        stage: { kind: 'failed-after-create', requestId },
      },
      requestId,
    });

    expect(statement).toContain(`stendar requests show ${requestId}`);
    expect(statement).toContain(`stendar requests decide ${requestId} --reject`);
    expect(statement).toContain(`stendar requests receipt ${requestId}`);
    expect(statement).not.toContain('no accept');
    expect(repeatAdvice(statement)).toEqual([]);
  });
});
