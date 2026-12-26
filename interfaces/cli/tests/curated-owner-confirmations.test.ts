import type { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { Command } from 'commander';
import { describe, expect, it, vi } from 'vitest';
import { onceTheCommandReads } from './passphrase-terminal-harness.js';
import { executeCuratedCommand, type CuratedConnection } from '../src/integration/curated.js';
import type { ConnectionsRuntime } from '../src/integration/curated-connections.js';
import {
  ownerAskTerms,
  ownerConfirmationPrompt,
  registerOwnerAssociationsCommands,
} from '../src/integration/curated-owner-associations.js';
import { markerGate } from '../src/integration/login-passphrase.js';
import { matching } from '../../../tests/matchers.js';
import { checkWith, failingAt, outcomeUnknownCases, told } from './outcome-unknown.js';

const confirmationId = `oco_${'a'.repeat(32)}`;
const otherConfirmationId = `oco_${'b'.repeat(32)}`;
const inputDigest = 'c'.repeat(64);
const credentialId = `ncr_${'d'.repeat(32)}`;
const prompt = String(ownerConfirmationPrompt);

const waitingAsk = {
  confirmationId,
  operationId: 'authority.emergency.resume',
  inputJson: JSON.stringify({
    idempotencyKey: 'resume-1',
    callerRequestId: 'caller-1',
    scope: { kind: 'global' },
  }),
  inputDigest,
  judgedFactJson: JSON.stringify({ kind: 'read', value: ['emr_1'] }),
  credentialId,
  agentId: 'agent-1',
  associationId: `cra_${'e'.repeat(32)}`,
  createdAt: '2026-12-22T03:00:00.000Z',
  expiresAt: '2026-12-22T03:10:00.000Z',
  state: 'pending',
  resolvedAt: null,
};

const listed = { kind: 'listed', confirmations: [waitingAsk], nextAfter: null };

const confirmed = {
  kind: 'confirmed',
  confirmation: { ...waitingAsk, state: 'confirmed', resolvedAt: '2026-12-22T03:01:00.000Z' },
  invocation: { kind: 'succeeded', resultKind: 'resumed' },
};

const capture = (observe?: (written: string) => void) => {
  let value = '';
  return {
    stream: new Writable({
      write(chunk, _encoding, done) {
        value += String(chunk);
        observe?.(value);
        done();
      },
    }),
    value: () => value,
  };
};

const connection = (invoke: CuratedConnection['invoke']): CuratedConnection => ({
  capabilities: async () => ({ kind: 'capabilities' }),
  invoke,
  beginFreshChallenge: async () => {
    throw new Error('owner confirmations never use the fresh challenge path');
  },
  decisionSignature: () => {
    throw new Error('owner confirmations never sign a decision');
  },
  lastRequestId: () => undefined,
  sessionProof: () => {
    throw new Error('owner confirmations never prove a session method');
  },
  session: { humanId: 'human-1', sessionId: 'session-1', runtimeInstanceId: 'runtime-1' },
});

class RawCapableTerminal extends PassThrough {
  isRaw = false;

  setRawMode(mode: boolean): this {
    this.isRaw = mode;
    return this;
  }
}

const onceAfterPrompt = (stdin: EventEmitter, respond: () => void) => {
  let prompted = false;
  return (written: string) => {
    if (prompted || !written.endsWith(prompt)) return;
    prompted = true;
    onceTheCommandReads(stdin, respond);
  };
};

const run = async (
  argv: readonly string[],
  client: CuratedConnection,
  typed: string | undefined,
) => {
  const stdout = capture();
  const stdin = new RawCapableTerminal();
  const observe = onceAfterPrompt(stdin, () => {
    if (typed === undefined) stdin.end();
    else stdin.write(typed);
  });
  const stderr = capture(observe);
  const input = {
    stdin,
    stdinIsTTY: true,
    readFileDescriptor: () => Buffer.alloc(0),
    env: {},
    markerGate: markerGate(),
  } satisfies NonNullable<ConnectionsRuntime['input']>;
  const value: ConnectionsRuntime = {
    stdout: stdout.stream,
    stderr: Object.assign(stderr.stream, { isTTY: true }),
    connect: vi.fn(() => client),
    writeDescriptor: () => undefined,
    input,
  };
  const program = new Command();
  program.exitOverride();
  const outcome: { exitCode?: number } = {};
  registerOwnerAssociationsCommands(program.command('owner'), (command, prepare) => {
    command.action(async (...args: unknown[]) => {
      outcome.exitCode = await executeCuratedCommand(prepare(...args).command, value);
    });
  });
  await program.parseAsync(['owner', 'confirmations', ...argv], { from: 'user' });
  return { stdout: stdout.value(), stderr: stderr.value(), ...outcome };
};

const world = (answers: Readonly<Record<string, unknown>>) => {
  const calls: { readonly operationId: string; readonly input: unknown }[] = [];
  const client = connection(async (operationId: string, input?: unknown) => {
    calls.push({ operationId, input });
    if (!(operationId in answers)) throw new Error(`unexpected operation ${operationId}`);
    return answers[operationId];
  });
  return { calls, client };
};

describe('the terms of a waiting ask', () => {
  it('shows a long ask a page at a time on an ordinary terminal, every input field in order, with the prompt on the last page', () => {
    const carriedFrom = Array.from(
      { length: 64 },
      (_, index) => `carried-${String(index)}-${'x'.repeat(32)}`,
    );
    const shown = ownerAskTerms({
      ...waitingAsk,
      operationId: 'authority.agent-card-approvals.set',
      inputJson: JSON.stringify({ credentialId, carriedFrom, expectedVersion: 3 }),
    } as Parameters<typeof ownerAskTerms>[0]);
    if (shown.kind !== 'paged') throw new Error(`a long ask is paged, not ${shown.kind}`);
    const screens = shown.screensFor({ rows: 24, columns: 80 });
    if (screens === 'terminal-too-small') throw new Error('an ordinary terminal fits a long ask');
    expect(screens.pages.length).toBeGreaterThan(0);
    const rows = [...screens.pages.flatMap((page) => page.terms), ...screens.last].map(String);
    const shownText = rows.join('');
    expect(shownText).toContain('authority.agent-card-approvals.set');
    expect(shownText).toContain('carried-0');
    expect(shownText.indexOf('carried-63')).toBeGreaterThan(shownText.indexOf('carried-0'));
    expect(shownText).toContain('expectedVersion');
    expect(rows.at(-1)).toBe('Nothing changes unless you confirm.');
  });
});

describe('stendar owner confirmations confirm', () => {
  it('shows the operation, the agent credential, when the ask ends and every input field before the prompt, and sends the digest of the shown ask once yes is typed', async () => {
    const { calls, client } = world({
      'identity.owner.confirmations.list': listed,
      'identity.owner.confirmation.confirm': confirmed,
    });

    const result = await run(['confirm', '--confirmation', confirmationId], client, 'yes\r');

    expect(result.exitCode).toBe(0);
    const shown = result.stderr.slice(0, result.stderr.lastIndexOf(prompt));
    for (const expected of [
      'A linked credential asks you to confirm',
      'Operation: authority.emergency.resume',
      `Linked credential: ${credentialId}`,
      'The ask ends at: 2026-12-22T03:10:00.000Z',
      'scope: {\\"kind\\":\\"global\\"}',
      'idempotencyKey: \\"resume-1\\"',
    ]) {
      expect(shown).toContain(expected);
    }
    expect(calls).toEqual([
      { operationId: 'identity.owner.confirmations.list', input: { confirmationId } },
      {
        operationId: 'identity.owner.confirmation.confirm',
        input: { confirmationId, inputDigest },
      },
    ]);
    expect(JSON.parse(result.stdout.trim())).toEqual(confirmed);
  });

  it.each([
    ['ran the change', confirmed, 0, null],
    [
      'closed the ask but the change itself was refused',
      {
        kind: 'not-applied',
        confirmation: confirmed.confirmation,
        invocation: { kind: 'refused', code: 'version_conflict' },
      },
      2,
      'Nothing changed: the change itself was refused.',
    ],
    [
      "closed the ask but can't tell whether the change was made",
      { kind: 'not-applied', confirmation: confirmed.confirmation, invocation: { kind: 'failed' } },
      6,
      'whether the change was made is unknown',
    ],
    [
      'ran the change but its reply failed the output check',
      {
        kind: 'not-applied',
        confirmation: listed.confirmations[0],
        invocation: { kind: 'rejected', code: 'OUTPUT_INVALID' },
      },
      6,
      'whether the change was made is unknown',
    ],
    [
      'ran the change but its reply was too large',
      {
        kind: 'not-applied',
        confirmation: listed.confirmations[0],
        invocation: { kind: 'refused', code: 'OUTPUT_TOO_LARGE' },
      },
      6,
      'whether the change was made is unknown',
    ],
    [
      'closed the ask because what it was judged on changed',
      { kind: 'rejected', reason: 'state-changed' },
      2,
      'what the ask was judged on has changed since it was made',
    ],
    [
      'could not run the change, so the ask still waits',
      { kind: 'rejected', reason: 'not-answered' },
      2,
      'Nothing changed and the ask still waits',
    ],
    [
      "could not run the change because a stored record it reads can't be read",
      { kind: 'rejected', reason: 'stored-record-unreadable' },
      2,
      "a stored record the change has to read can't be read",
    ],
  ] as const)(
    'tells the owner when the answer %s, and exits with the code for that outcome',
    async (_outcome, answer, exitCode, told) => {
      const { client } = world({
        'identity.owner.confirmations.list': listed,
        'identity.owner.confirmation.confirm': answer,
      });

      const result = await run(['confirm', '--confirmation', confirmationId], client, 'yes\r');

      expect(result.exitCode).toBe(exitCode);
      expect(JSON.parse(result.stdout.trim())).toEqual(
        exitCode === 0 ? answer : { requestId: matching.any(String), result: answer },
      );
      const after = result.stderr.slice(result.stderr.lastIndexOf(prompt));
      if (told === null) expect(after).not.toContain('Nothing changed');
      else expect(after).toContain(told);
    },
  );

  it('sends no confirmation when anything but yes is typed or the terminal input ends, and says the ask still waits', async () => {
    for (const typed of ['no\r', undefined]) {
      const { calls, client } = world({ 'identity.owner.confirmations.list': listed });

      const result = await run(['confirm', '--confirmation', confirmationId], client, typed);

      expect(result.exitCode).toBe(2);
      expect(calls.map((call) => call.operationId)).toEqual(['identity.owner.confirmations.list']);
      expect(result.stderr).toContain('Nothing was confirmed, and the ask still waits.');
    }
  });

  it('refuses an ask that does not wait for the owner, shows no terms and sends nothing', async () => {
    const { calls, client } = world({ 'identity.owner.confirmations.list': listed });

    const result = await run(['confirm', '--confirmation', otherConfirmationId], client, 'yes\r');

    expect(result.exitCode).toBe(2);
    expect(result.stderr).not.toContain(prompt);
    expect(calls.map((call) => call.operationId)).toEqual(['identity.owner.confirmations.list']);
    expect(JSON.parse(result.stdout.trim())).toMatchObject({
      result: { kind: 'not-waiting', confirmationId: otherConfirmationId },
    });
  });
});

const stateChangingOwnerConfirmationCommands = [
  {
    command: 'owner confirmations confirm',
    argv: ['confirm', '--confirmation', confirmationId],
    write: 'identity.owner.confirmation.confirm',
    next: told(
      `It may have confirmed ask ${confirmationId} and run the change it asked for. An ask is confirmed at most once. Check with: stendar owner confirmations show --confirmation ${confirmationId}. If its state is pending, it was not confirmed and still waits for your answer. If it is confirmed, check the state the change touches, such as stendar emergency list for an emergency resume or stendar credential list for card approvals. If it is declined, expired, withdrawn or outdated, nothing changed.`,
    ),
    answers: { 'identity.owner.confirmations.list': listed },
    typed: 'yes\r',
  },
  {
    command: 'owner confirmations decline',
    argv: ['decline', '--confirmation', confirmationId],
    write: 'identity.owner.confirmation.decline',
    next: checkWith(`stendar owner confirmations show --confirmation ${confirmationId}`),
    answers: {},
    typed: undefined,
  },
];

outcomeUnknownCases(
  stateChangingOwnerConfirmationCommands,
  async (row, failWrite) => {
    const daemon = failingAt(row.write, row.answers, failWrite);
    const result = await run(row.argv, connection(daemon.invoke), row.typed);
    return { ...result, writeKeys: daemon.writeKeys };
  },
  { attempts: 1, firstRow: 'one-test-like-the-rest' },
);
