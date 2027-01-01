import { Writable } from 'node:stream';
import { Command } from 'commander';
import { describe, expect, it, vi } from 'vitest';
import {
  executeCuratedCommand,
  registerCuratedCommands,
  type CuratedConnection,
  type CuratedRuntime,
} from '../src/integration/curated.js';
import { registerApprovalSettingsCommands } from '../src/integration/curated-approval-settings.js';
import { failureEnvelope } from './failure-envelope.js';
import { checkWith, failingAt, outcomeUnknownCases } from './outcome-unknown.js';
import { withoutReplies } from './runtime-refusals.js';
import { unusedClient } from './checked-client.js';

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
    throw new Error('approval settings never use the fresh challenge path');
  },
  decisionSignature: () => {
    throw new Error('approval settings never sign a decision');
  },
  lastRequestId: () => undefined,
  reply: withoutReplies,
  sessionProof: () => {
    throw new Error('approval settings never prove a session method');
  },
  session: {
    humanId: 'human-1',
    sessionId: 'session-1',
    runtimeInstanceId: 'runtime-1',
  },
});

const run = async (argv: readonly string[], client: CuratedConnection) => {
  const stdout = capture();
  const stderr = capture();
  const value: CuratedRuntime = {
    stdout: stdout.stream,
    stderr: stderr.stream,
    connect: () => client,
    writeDescriptor: () => undefined,
  };
  const program = new Command();
  program.exitOverride();
  const outcome: { exitCode?: number } = {};
  registerApprovalSettingsCommands(program, (command, prepare) => {
    command.action(async (...args: unknown[]) => {
      const prepared = prepare(...args);
      outcome.exitCode = await executeCuratedCommand(prepared.command, value);
    });
  });
  await program.parseAsync([...argv], { from: 'user' });
  return { stdout: stdout.value(), stderr: stderr.value(), ...outcome };
};

interface InvokeCall {
  readonly operationId: string;
  readonly input: unknown;
}

const settingsWorld = (read: unknown, written?: unknown) => {
  const calls: InvokeCall[] = [];
  const invoke = vi.fn(async (operationId: string, input?: unknown) => {
    calls.push({ operationId, input });
    if (operationId === 'authority.approval-settings.read') return read;
    if (operationId === 'authority.approval-settings.set') return written;
    throw new Error(`unexpected operation ${operationId}`);
  });
  return { calls, client: connection(invoke) };
};

const storedSettings = {
  kind: 'settings',
  settings: [
    { settingKey: 'global', value: { kind: 'no_expiry' }, version: 3 },
    {
      settingKey: 'effect_type:exchange',
      value: { kind: 'milliseconds', milliseconds: 600_000 },
      version: 1,
    },
  ],
  defaultMilliseconds: 900_000,
};

describe('stendar approval-settings set', () => {
  it('writes the parsed validity against the version of the stored setting for that key', async () => {
    const written = {
      kind: 'set',
      setting: {
        settingKey: 'effect_type:exchange',
        value: { kind: 'milliseconds', milliseconds: 3_600_000 },
        version: 2,
      },
    };
    const settings = settingsWorld(storedSettings, written);

    const result = await run(
      ['approval-settings', 'set', '--key', 'effect_type:exchange', '--validity', '1h'],
      settings.client,
    );

    expect(result.exitCode).toBe(0);
    expect(settings.calls).toEqual([
      { operationId: 'authority.approval-settings.read', input: {} },
      {
        operationId: 'authority.approval-settings.set',
        input: {
          settingKey: 'effect_type:exchange',
          value: { kind: 'milliseconds', milliseconds: 3_600_000 },
          expectedVersion: 1,
        },
      },
    ]);
    expect(JSON.parse(result.stdout)).toEqual(written);
  });

  it('resets an unstored key to the default variant at version 0', async () => {
    const settings = settingsWorld(storedSettings, {
      kind: 'set',
      setting: { settingKey: 'effect_type:transfer', value: { kind: 'default' }, version: 1 },
    });

    const result = await run(
      ['approval-settings', 'set', '--key', 'effect_type:transfer', '--validity', 'default'],
      settings.client,
    );

    expect(result.exitCode).toBe(0);
    expect(settings.calls[1]).toEqual({
      operationId: 'authority.approval-settings.set',
      input: { settingKey: 'effect_type:transfer', value: { kind: 'default' }, expectedVersion: 0 },
    });
  });

  it('prints a version conflict from the write and exits 2', async () => {
    const conflict = {
      kind: 'version_conflict',
      setting: { settingKey: 'global', value: { kind: 'no_expiry' }, version: 4 },
    };
    const settings = settingsWorld(storedSettings, conflict);

    const result = await run(
      ['approval-settings', 'set', '--key', 'global', '--validity', 'no-expiry'],
      settings.client,
    );

    expect(result.exitCode).toBe(2);
    expect(settings.calls[1]?.input).toEqual({
      settingKey: 'global',
      value: { kind: 'no_expiry' },
      expectedVersion: 3,
    });
    expect(JSON.parse(result.stdout)).toEqual(failureEnvelope(conflict));
  });

  it('prints a refused settings read and exits 2 without writing', async () => {
    const settings = settingsWorld({ kind: 'forbidden' });

    const result = await run(
      ['approval-settings', 'set', '--key', 'global', '--validity', '30m'],
      settings.client,
    );

    expect(result.exitCode).toBe(2);
    expect(settings.calls.map((call) => call.operationId)).toEqual([
      'authority.approval-settings.read',
    ]);
    expect(JSON.parse(result.stdout)).toEqual(failureEnvelope({ kind: 'forbidden' }));
  });

  it.each([
    ['a non-record read', 'settings'],
    ['a settings read without a settings list', { kind: 'settings', settings: null }],
    [
      'a stored setting for the key without an integer version',
      { kind: 'settings', settings: [{ settingKey: 'global', version: '3' }] },
    ],
  ])('exits 3 as a malformed runtime response without writing for %s', async (_case, read) => {
    const settings = settingsWorld(read);

    const result = await run(
      ['approval-settings', 'set', '--key', 'global', '--validity', '30m'],
      settings.client,
    );

    expect(result.exitCode).toBe(3);
    expect(settings.calls.map((call) => call.operationId)).toEqual([
      'authority.approval-settings.read',
    ]);
    expect(JSON.parse(result.stdout)).toEqual(
      failureEnvelope({
        kind: 'command-failed',
        code: 'MALFORMED_RESPONSE',
      }),
    );
  });

  it.each(['soon', '0h', '1.5h', ''])(
    'rejects the validity text %j with exit 2 before connecting',
    async (validity) => {
      const connected = vi.fn();
      const output = capture();
      const errors = capture();
      let exitCode = 0;
      const program = new Command();
      program.exitOverride();
      registerCuratedCommands(program, {
        stdin: process.stdin,
        stdout: output.stream,
        stderr: errors.stream,
        env: {},
        platform: 'linux',
        stdinIsTTY: false,
        readFileDescriptor: () => Buffer.alloc(0),
        setExitCode: (code) => {
          exitCode = code;
        },
        exitCode: () => exitCode,
        sessionKey: {
          publicKey: new Uint8Array(32),
          sign: () => new Uint8Array(64),
          privateMaterialCleared: () => false,
        },
        ceremony: async () => {
          connected();
          throw new Error('must not connect');
        },
      });

      await program.parseAsync(
        ['approval-settings', 'set', '--key', 'effect_type:exchange', '--validity', validity],
        { from: 'user' },
      );

      expect(exitCode).toBe(2);
      expect(JSON.parse(output.value())).toMatchObject(
        failureEnvelope({ kind: 'command-failed', code: 'REJECTED' }),
      );
      expect(errors.value()).toBe(
        '--validity must be default, no-expiry, or a positive whole number of m, h, or d.\n',
      );
      expect(connected).not.toHaveBeenCalled();
    },
  );
});

describe('stendar approval-settings show', () => {
  it('reads the stored settings with an empty input and prints them', async () => {
    const settings = settingsWorld(storedSettings);

    const result = await run(['approval-settings', 'show'], settings.client);

    expect(result.exitCode).toBe(0);
    expect(settings.calls).toEqual([
      { operationId: 'authority.approval-settings.read', input: {} },
    ]);
    expect(JSON.parse(result.stdout)).toEqual(storedSettings);
  });
});

const stateChangingApprovalSettingsCommands = [
  {
    command: 'approval-settings set',
    argv: ['approval-settings', 'set', '--key', 'effect_type:exchange', '--validity', '1h'],
    write: 'authority.approval-settings.set',
    next: checkWith('stendar approval-settings show'),
    answers: { 'authority.approval-settings.read': storedSettings },
  },
];

outcomeUnknownCases(
  stateChangingApprovalSettingsCommands,
  async (row, failWrite) => {
    const daemon = failingAt(row.write, row.answers, failWrite);
    const result = await run(row.argv, connection(daemon.invoke));
    return { ...result, writeKeys: daemon.writeKeys };
  },
  { through: 'the-older-calls', firstRow: 'one-test-like-the-rest' },
);

const capWorld = (read: unknown, written?: unknown) => {
  const calls: InvokeCall[] = [];
  const invoke = vi.fn(async (operationId: string, input?: unknown) => {
    calls.push({ operationId, input });
    if (operationId === 'authority.card-approval-cap.read') return read;
    if (operationId === 'authority.card-approval-cap.set') return written;
    throw new Error(`unexpected operation ${operationId}`);
  });
  return { calls, client: connection(invoke) };
};

const storedCap = {
  kind: 'cap',
  setting: { kind: 'set', cap: { kind: 'bounded', amount: '50' }, version: 2 },
};

describe('stendar approval-settings card-cap', () => {
  it('prints the stored card approval cap', async () => {
    const cap = capWorld(storedCap);

    const result = await run(['approval-settings', 'card-cap', 'show'], cap.client);

    expect(result.exitCode).toBe(0);
    expect(cap.calls).toEqual([{ operationId: 'authority.card-approval-cap.read', input: {} }]);
    expect(JSON.parse(result.stdout)).toEqual(storedCap);
  });

  it.each([
    [['--max', '250.5'], { kind: 'bounded', amount: '250.5' }],
    [['--none'], { kind: 'unbounded' }],
  ])('writes %j against the version of the stored cap', async (flags, written) => {
    const set = {
      kind: 'set',
      setting: { kind: 'set', cap: written, version: 3 },
    };
    const cap = capWorld(storedCap, set);

    const result = await run(['approval-settings', 'card-cap', 'set', ...flags], cap.client);

    expect(result.exitCode).toBe(0);
    expect(cap.calls[1]).toEqual({
      operationId: 'authority.card-approval-cap.set',
      input: { cap: written, expectedVersion: 2 },
    });
    expect(JSON.parse(result.stdout)).toEqual(set);
  });

  it('writes the first cap at version 0 when none is stored', async () => {
    const cap = capWorld(
      { kind: 'cap', setting: { kind: 'unset', version: 0 } },
      { kind: 'set', setting: { kind: 'set', cap: { kind: 'unbounded' }, version: 1 } },
    );

    await run(['approval-settings', 'card-cap', 'set', '--none'], cap.client);

    expect(cap.calls[1]?.input).toEqual({ cap: { kind: 'unbounded' }, expectedVersion: 0 });
  });

  it.each([[[]], [['--max', '10', '--none']], [['--max', 'ten']], [['--max', '-5']]])(
    'refuses %j without reaching the runtime',
    async (flags) => {
      const cap = capWorld(storedCap);

      await expect(
        run(['approval-settings', 'card-cap', 'set', ...flags], cap.client),
      ).rejects.toThrow('Give exactly one of --max');
      expect(cap.calls).toEqual([]);
    },
  );
});
