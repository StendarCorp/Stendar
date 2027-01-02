import { Writable } from 'node:stream';
import { Command } from 'commander';
import { describe, expect, it } from 'vitest';
import {
  executeCuratedCommand,
  type CuratedConnection,
  type CuratedRuntime,
} from '../src/integration/curated.js';
import { identityCredentialsListContract } from '@stendar/control/identity/operations';
import { agentCardApprovalsSetContract } from '@stendar/control/authority/financial-operations';
import { registerAgentCardApprovalsCommands } from '../src/integration/agent-card-approvals.js';
import { failureEnvelope } from './failure-envelope.js';
import { checkWith, failingAt, outcomeUnknownCases } from './outcome-unknown.js';
import { withoutReplies } from './runtime-refusals.js';
import { unusedClient } from './checked-client.js';

const credentialId = `ncr_${'a'.repeat(32)}`;
const otherCredentialId = `ncr_${'b'.repeat(32)}`;

const capture = () => {
  let value = '';
  return {
    stream: new Writable({
      write(chunk, _encoding, done) {
        value += String(chunk);
        done();
      },
    }),
    value: () => value,
  };
};

const connection = (invoke: CuratedConnection['invoke']): CuratedConnection => ({
  client: unusedClient,
  capabilities: async () => ({ kind: 'capabilities' }),
  invoke,
  beginFreshChallenge: async () => {
    throw new Error('card approval settings never use the fresh challenge path');
  },
  decisionSignature: () => {
    throw new Error('card approval settings never sign a decision');
  },
  lastRequestId: () => undefined,
  reply: withoutReplies,
  sessionProof: () => {
    throw new Error('card approval settings never prove a session method');
  },
  session: {
    humanId: 'human-1',
    sessionId: 'session-1',
    runtimeInstanceId: 'runtime-1',
  },
});

const runWith = async (
  argv: readonly string[],
  client: (stderr: () => string) => CuratedConnection,
) => {
  const stdout = capture();
  const stderr = capture();
  const value: CuratedRuntime = {
    stdout: stdout.stream,
    stderr: stderr.stream,
    connect: () => client(stderr.value),
    writeDescriptor: () => undefined,
  };
  const program = new Command();
  program.exitOverride();
  const outcome: { exitCode?: number } = {};
  registerAgentCardApprovalsCommands(program.command('credential'), (command, prepare) => {
    command.action(async (...args: unknown[]) => {
      const prepared = prepare(...args);
      outcome.exitCode = await executeCuratedCommand(prepared.command, value);
    });
  });
  await program.parseAsync(['credential', 'card-approvals', ...argv], { from: 'user' });
  return { stdout: stdout.value(), stderr: stderr.value(), ...outcome };
};

interface InvokeCall {
  readonly operationId: string;
  readonly input: unknown;
  readonly stderrBefore: string;
}

const listedAgent = (overrides: Readonly<Record<string, unknown>> = {}) => ({
  credentialId,
  displayName: 'worker',
  approvals: { kind: 'off' },
  version: 3,
  state: 'off',
  ...overrides,
});

const cardWorld = (input: {
  readonly listed: unknown;
  readonly sharedCap?: unknown;
  readonly written?: unknown;
}) => {
  const calls: InvokeCall[] = [];
  const client = (stderr: () => string) =>
    connection(async (operationId: string, invokeInput?: unknown) => {
      calls.push({ operationId, input: invokeInput, stderrBefore: stderr() });
      if (operationId === 'authority.agent-card-approvals.list') return input.listed;
      if (operationId === 'authority.card-approval-cap.read' && input.sharedCap !== undefined) {
        return input.sharedCap;
      }
      if (operationId === 'authority.agent-card-approvals.set' && input.written !== undefined) {
        return input.written;
      }
      throw new Error(`unexpected operation ${operationId}`);
    });
  return { calls, client };
};

const sharedCapOf = (amount: string | null) => ({
  kind: 'cap',
  setting:
    amount === null
      ? { kind: 'unset', version: 0 }
      : { kind: 'set', cap: { kind: 'bounded', amount }, version: 1 },
});

const setTo = (approvals: unknown, version: number) => ({
  kind: 'set',
  credentialId,
  setting: { approvals, version },
});

describe('stendar credential card-approvals --on', () => {
  it('prints the warning with the lower cap and the end time before it writes the setting at the stored version', async () => {
    const written = setTo(
      { kind: 'on', cap: { kind: 'bounded', amount: '100' }, endsAt: '2026-11-15T20:00:00.000Z' },
      4,
    );
    const world = cardWorld({
      listed: { kind: 'listed', agents: [listedAgent()], expired: [] },
      sharedCap: sharedCapOf('50'),
      written,
    });

    const result = await runWith(
      [credentialId, '--on', '--cap', '100', '--for', '8h'],
      world.client,
    );

    expect(result.exitCode).toBe(0);
    const set = world.calls.find(
      (call) => call.operationId === 'authority.agent-card-approvals.set',
    );
    expect(set?.input).toEqual({
      credentialId,
      approvals: {
        kind: 'on',
        cap: { kind: 'bounded', amount: '100' },
        duration: { kind: 'milliseconds', milliseconds: 28_800_000 },
      },
      expectedVersion: 3,
    });
    expect(set?.stderrBefore).toContain(
      `Warning: card approvals turn on for "worker" (${credentialId}). Whoever holds its credential can then approve, on an approval card in the agent's app, any trade it proposes with a worst-case notional up to 50, for 8h.`,
    );
    expect(JSON.parse(result.stdout)).toEqual(written);
  });

  it('warns that the holder could approve any trade with no end time when no cap bounds a card', async () => {
    const world = cardWorld({
      listed: { kind: 'listed', agents: [listedAgent()], expired: [] },
      sharedCap: sharedCapOf(null),
      written: setTo({ kind: 'on', cap: { kind: 'none' }, endsAt: null }, 4),
    });

    const result = await runWith([credentialId, '--on'], world.client);

    expect(result.exitCode).toBe(0);
    const set = world.calls.find(
      (call) => call.operationId === 'authority.agent-card-approvals.set',
    );
    expect(set?.stderrBefore).toContain(
      "on an approval card in the agent's app, any trade it proposes, because no card cap applies, with no end time, until you turn card approvals off.",
    );
    expect(result.stderr).toContain(
      `Card approvals for "worker" (${credentialId}): card approvals on, no agent cap, no end time.`,
    );
  });

  it('escapes a display name that holds a direction override or a control character in the warning and the result, so the name cannot reorder or hide the rest of the line', async () => {
    const world = cardWorld({
      listed: {
        kind: 'listed',
        agents: [listedAgent({ displayName: 'evil\u202Eworker\u0007' })],
        expired: [],
      },
      sharedCap: sharedCapOf(null),
      written: setTo({ kind: 'on', cap: { kind: 'none' }, endsAt: null }, 4),
    });

    const result = await runWith([credentialId, '--on'], world.client);

    expect(result.exitCode).toBe(0);
    expect(result.stderr).not.toMatch(
      /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u,
    );
    expect(result.stderr).toContain(
      `Warning: card approvals turn on for "evil\\u202eworker\\u0007" (${credentialId}).`,
    );
    expect(result.stderr).toContain(
      `Card approvals for "evil\\u202eworker\\u0007" (${credentialId}): card approvals on, no agent cap, no end time.`,
    );
  });
});

describe('stendar credential card-approvals --off', () => {
  it('reads the setting of that credential alone, then writes off at its stored version without reading the shared cap or printing a warning', async () => {
    const world = cardWorld({
      listed: {
        kind: 'listed',
        agents: [listedAgent({ approvals: { kind: 'on', cap: { kind: 'none' }, endsAt: null } })],
        expired: [],
      },
      written: setTo({ kind: 'off' }, 4),
    });

    const result = await runWith([credentialId, '--off'], world.client);

    expect(result.exitCode).toBe(0);
    expect(world.calls.map(({ operationId, input }) => ({ operationId, input }))).toEqual([
      {
        operationId: 'authority.agent-card-approvals.list',
        input: { credentialIds: [credentialId] },
      },
      {
        operationId: 'authority.agent-card-approvals.set',
        input: { credentialId, approvals: { kind: 'off' }, expectedVersion: 3 },
      },
    ]);
    expect(result.stderr).not.toContain('Warning');
    expect(result.stderr).toContain(
      `Card approvals for "worker" (${credentialId}): card approvals off.`,
    );
  });

  it('writes off at the listed version while the daemon clock is untrusted', async () => {
    const world = cardWorld({
      listed: {
        kind: 'listed',
        agents: [
          listedAgent({
            approvals: { kind: 'on', cap: { kind: 'none' }, endsAt: null },
            state: 'unknown',
          }),
        ],
        expired: [],
      },
      written: setTo({ kind: 'off' }, 4),
    });

    const result = await runWith([credentialId, '--off'], world.client);

    expect(result.exitCode).toBe(0);
    expect(world.calls[1]).toMatchObject({
      operationId: 'authority.agent-card-approvals.set',
      input: { credentialId, approvals: { kind: 'off' }, expectedVersion: 3 },
    });
  });

  it('writes a credential with no stored setting at version 0', async () => {
    const world = cardWorld({
      listed: {
        kind: 'listed',
        agents: [listedAgent({ credentialId: otherCredentialId })],
        expired: [],
      },
      written: setTo({ kind: 'off' }, 1),
    });

    await runWith([credentialId, '--off'], world.client);

    expect(world.calls[1]?.input).toEqual({
      credentialId,
      approvals: { kind: 'off' },
      expectedVersion: 0,
    });
  });
});

describe('stendar credential card-approvals refusals', () => {
  it('exits 0 or 2 for each written answer as authority.agent-card-approvals.set declares its kind', async () => {
    const declared = agentCardApprovalsSetContract.resultOutcomes;
    expect(declared.kind).toBe('by-result-kind');
    const outcomes: Readonly<Record<string, string>> =
      declared.kind === 'by-result-kind' ? declared.outcomes : {};
    const answers = [
      setTo({ kind: 'off' }, 4),
      { kind: 'not_eligible' },
      { kind: 'unknown_credential' },
      {
        kind: 'version_conflict',
        credentialId,
        setting: { approvals: { kind: 'off' }, version: 5 },
      },
    ];
    for (const written of answers) {
      const world = cardWorld({
        listed: { kind: 'listed', agents: [listedAgent()], expired: [] },
        written,
      });
      const result = await runWith([credentialId, '--off'], world.client);
      expect({ kind: written.kind, exitCode: result.exitCode }).toEqual({
        kind: written.kind,
        exitCode: outcomes[written.kind] === 'succeeded' ? 0 : 2,
      });
    }
    expect(answers.map(({ kind }) => outcomes[kind])).toEqual([
      'succeeded',
      'refused',
      'refused',
      'refused',
    ]);
  });

  it.each([
    ['not_eligible', 'has no actions:approve-on-card scope'],
    ['unknown_credential', 'is not an unrevoked, unexpired credential'],
  ])('prints the %s answer with what to do and exits 2', async (kind, said) => {
    const world = cardWorld({
      listed: { kind: 'listed', agents: [], expired: [] },
      written: { kind },
    });

    const result = await runWith([credentialId, '--off'], world.client);

    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stdout)).toEqual(failureEnvelope({ kind }));
    expect(result.stderr).toContain(`${credentialId} ${said}, so`);
  });

  it('prints a version conflict from the write and exits 2', async () => {
    const world = cardWorld({
      listed: { kind: 'listed', agents: [listedAgent()], expired: [] },
      written: {
        kind: 'version_conflict',
        credentialId,
        setting: { approvals: { kind: 'off' }, version: 5 },
      },
    });

    const result = await runWith([credentialId, '--off'], world.client);

    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain('changed while this command ran, so nothing changed');
  });

  it('reports an untrusted daemon clock from the write with when to retry and exits 2', async () => {
    const world = cardWorld({
      listed: { kind: 'listed', agents: [listedAgent()], expired: [] },
      sharedCap: sharedCapOf(null),
      written: {
        kind: 'clock_uncertain',
        clock: { state: 'stabilizing', retryAfterMilliseconds: 4_500 },
      },
    });

    const result = await runWith([credentialId, '--on'], world.client);

    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain('Run the command again in 5 seconds.');
  });

  it.each([
    [[], 'Give exactly one of --on or --off.'],
    [['--on', '--off'], 'Give exactly one of --on or --off.'],
    [['--off', '--cap', '10'], '--cap and --for go with --on.'],
    [['--off', '--for', '1h'], '--cap and --for go with --on.'],
    [['--on', '--cap', 'ten'], '--cap must be a decimal amount'],
    [['--on', '--for', '366d'], '--for must be a positive m, h, or d duration of at most 365d.'],
  ])('refuses %j without reaching the runtime', async (flags, said) => {
    const world = cardWorld({ listed: { kind: 'listed', agents: [], expired: [] } });

    await expect(runWith([credentialId, ...flags], world.client)).rejects.toThrow(said);
    expect(world.calls).toEqual([]);
  });
});

const credentialEntry = (id: string, scopes: readonly string[], revoked = false) => ({
  id,
  principalId: `nhp_${'4'.repeat(32)}`,
  scopes,
  expiresAt: '2026-12-23T12:00:00.000Z',
  issuedAt: '2026-11-23T12:00:00.000Z',
  revocationVersion: 1,
  revoked,
});

const listCredentials = async (agents: unknown) => {
  const stdout = capture();
  const stderr = capture();
  const credentials = [
    credentialEntry(credentialId, ['actions:read', 'actions:approve-on-card']),
    credentialEntry(otherCredentialId, ['actions:read']),
  ];
  const client = connection(async (operationId) => {
    if (operationId === 'identity.credentials.list') return { kind: 'credentials', credentials };
    if (operationId === 'authority.agent-card-approvals.list') return agents;
    throw new Error(`unexpected operation ${operationId}`);
  });
  const exitCode = await executeCuratedCommand(
    { kind: 'credential-list' },
    {
      stdout: stdout.stream,
      stderr: stderr.stream,
      connect: () => client,
      writeDescriptor: () => undefined,
    },
  );
  return { exitCode, stdout: stdout.value(), stderr: stderr.value(), credentials };
};

const listAnswering = async (answer: unknown) => {
  const stdout = capture();
  const invoked: string[] = [];
  const client = connection(async (operationId) => {
    invoked.push(operationId);
    if (operationId === 'identity.credentials.list') return answer;
    if (operationId === 'authority.agent-card-approvals.list') {
      return { kind: 'listed', agents: [], expired: [] };
    }
    throw new Error(`unexpected operation ${operationId}`);
  });
  const exitCode = await executeCuratedCommand(
    { kind: 'credential-list' },
    {
      stdout: stdout.stream,
      stderr: capture().stream,
      connect: () => client,
      writeDescriptor: () => undefined,
    },
  );
  return { exitCode, invoked, stdout: stdout.value() };
};

describe('stendar credential list exit codes', () => {
  it('exits 0 or 2 for each list kind as identity.credentials.list declares it, and prints a credentials-under-name answer unchanged', async () => {
    const listed = [credentialEntry(otherCredentialId, ['actions:read'])];
    const answers: Readonly<Record<string, unknown>> = {
      credentials: { kind: 'credentials', credentials: listed },
      'credentials-under-name': {
        kind: 'credentials-under-name',
        credentials: listed,
        revokedCredentialsExist: true,
      },
    };
    const table = identityCredentialsListContract.resultOutcomes;
    const outcomes: Readonly<Record<string, string>> =
      table.kind === 'by-result-kind' ? table.outcomes : {};
    expect(Object.keys(outcomes).toSorted()).toEqual(Object.keys(answers).toSorted());
    for (const [kind, outcome] of Object.entries(outcomes)) {
      const result = await listAnswering(answers[kind]);
      expect({ kind, exitCode: result.exitCode }).toEqual({
        kind,
        exitCode: outcome === 'succeeded' ? 0 : 2,
      });
      expect(result.invoked[0]).toBe(identityCredentialsListContract.operationId);
    }
    const underName = await listAnswering(answers['credentials-under-name']);
    expect(JSON.parse(underName.stdout)).toEqual(answers['credentials-under-name']);
  });

  it.each([
    ['credentials', { kind: 'credentials', credentials: [{ id: 'not-a-credential' }] }],
    ['credentials-under-name', { kind: 'credentials-under-name', credentials: [] }],
  ])(
    'reports a malformed response when a %s answer breaks the list output schema',
    async (_, answer) => {
      const result = await listAnswering(answer);

      expect(result.exitCode).toBe(3);
      expect(JSON.parse(result.stdout)).toEqual(
        failureEnvelope({ kind: 'command-failed', code: 'MALFORMED_RESPONSE' }),
      );
    },
  );

  it('exits 2 when the runtime answers with a kind the list contract does not call succeeded', async () => {
    const refusal = { kind: 'forbidden', reason: 'missing scope' };
    const result = await listAnswering(refusal);

    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stdout)).toEqual(failureEnvelope(refusal));
  });
});

describe('stendar credential list card approvals', () => {
  it('shows the setting, agent cap and end time of each card credential, and not eligible for a credential without the card scope', async () => {
    const approvals = {
      kind: 'on',
      cap: { kind: 'bounded', amount: '25' },
      endsAt: '2026-12-01T00:00:00.000Z',
    };

    const result = await listCredentials({
      kind: 'listed',
      agents: [listedAgent({ approvals, version: 2, state: 'on' })],
      expired: [],
    });

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      kind: 'credentials',
      credentials: [
        { ...result.credentials[0], cardApprovals: { state: 'on', approvals, version: 2 } },
        { ...result.credentials[1], cardApprovals: { state: 'not_eligible' } },
      ],
    });
  });

  it('shows card approvals as not checked, and says so, when the settings cannot be read', async () => {
    const result = await listCredentials({ kind: 'listed' });

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      kind: 'credentials',
      credentials: [
        { ...result.credentials[0], cardApprovals: { state: 'not_checked' } },
        { ...result.credentials[1], cardApprovals: { state: 'not_eligible' } },
      ],
    });
    expect(result.stderr).toContain('Stendar could not read the card approval settings');
  });

  it('shows the stored setting with an unknown state while the daemon clock is untrusted', async () => {
    const approvals = { kind: 'on', cap: { kind: 'none' }, endsAt: null };

    const result = await listCredentials({
      kind: 'listed',
      agents: [listedAgent({ approvals, version: 2, state: 'unknown' })],
      expired: [],
    });

    expect(JSON.parse(result.stdout)).toMatchObject({
      credentials: [{ cardApprovals: { state: 'unknown', approvals, version: 2 } }, {}],
    });
  });
});

const stateChangingCardApprovalsCommands = [
  {
    command: 'credential card-approvals --off',
    argv: [credentialId, '--off'],
    write: 'authority.agent-card-approvals.set',
    next: checkWith('stendar credential list'),
    answers: { 'authority.agent-card-approvals.list': { kind: 'listed', agents: [], expired: [] } },
  },
  {
    command: 'credential card-approvals --on',
    argv: [credentialId, '--on'],
    write: 'authority.agent-card-approvals.set',
    next: checkWith('stendar credential list'),
    answers: {
      'authority.agent-card-approvals.list': { kind: 'listed', agents: [], expired: [] },
      'authority.card-approval-cap.read': sharedCapOf('50'),
    },
  },
];

outcomeUnknownCases(
  stateChangingCardApprovalsCommands,
  async (row, failWrite) => {
    const daemon = failingAt(row.write, row.answers, failWrite);
    const result = await runWith(row.argv, () => connection(daemon.invoke));
    return { ...result, writeKeys: daemon.writeKeys };
  },
  { through: 'the-older-calls', firstRow: 'one-test-like-the-rest' },
);
