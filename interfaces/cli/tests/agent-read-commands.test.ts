import { randomBytes } from 'node:crypto';
import { chmod, mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  InvocationRejectedSchema,
  NonHumanCredentialPrincipalContextSchema,
  TraceCorrelationSchema,
} from '@stendar/control/contracts/domain-envelopes';
import { runIntegrationArgv } from '../src/integration/register.js';
import {
  fixtureListener,
  layout,
  listenerOptions,
  secretStdin,
  streams,
  tlsIdentity,
  writeTrust,
} from './owned-human-harness.js';

const credentialName = 'grok-bot';

const agentSecret = () =>
  `stendar_credential_ncr_${randomBytes(16).toString('hex')}_${randomBytes(32).toString('base64url')}`;

const agent = NonHumanCredentialPrincipalContextSchema.parse({
  kind: 'non-human-credential',
  principalId: 'agent-principal',
  principalKind: 'agent',
  credentialId: 'agent-credential',
  expiresAt: '2027-09-20T00:00:00.000Z',
  revocationVersion: 1,
  workspaceId: 'fixture-workspace',
  scopes: ['messaging:read'],
});

const relayStatus = {
  kind: 'status',
  relay: { state: 'disabled' },
  phones: [],
};

const channels = {
  kind: 'channels',
  channels: [
    {
      channelId: `mch_${'3'.repeat(32)}`,
      channelKind: 'paired-phone',
      version: 1,
      name: 'Ada phone',
    },
  ],
};

const trace = (requestId: string) =>
  TraceCorrelationSchema.parse({
    revision: 'trace-correlation.v1',
    kind: 'trace-correlation',
    traceId: 'trace_fixture',
    requestId,
  });

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

const missingScope = (requestId: string) =>
  InvocationRejectedSchema.parse({
    revision: 'invocation-rejected.v1',
    kind: 'invocation-rejected',
    code: 'MISSING_SCOPE',
    retryable: false,
    fieldIssues: [],
    nextActions: [],
    trace: trace(requestId),
  });

const agentWorld = async (
  options: {
    readonly writeCredential?: boolean;
    readonly scoped?: boolean;
    readonly agentComputer?: boolean;
  } = {},
) => {
  const identity = await tlsIdentity();
  const paths = await layout();
  await writeTrust(paths.config, identity);
  if (options.agentComputer === true) {
    await writeFile(
      join(paths.config, 'install-profile.json'),
      `${JSON.stringify({ version: 'install-profile.v1', profile: 'agent-computer', stateDirectory: paths.state })}\n`,
      { mode: 0o600 },
    );
  }
  const secret = agentSecret();
  if (options.writeCredential !== false) {
    const directory = join(paths.config, 'agent-credentials');
    await mkdir(directory, { mode: 0o700 });
    await chmod(directory, 0o700);
    const file = join(directory, `${credentialName}.credential`);
    await writeFile(file, `${secret}\n`, { mode: 0o600 });
    await chmod(file, 0o600);
  }
  const queried: string[] = [];
  const invoked: string[] = [];
  const ceremonies: string[] = [];
  const listener = await fixtureListener({
    ...listenerOptions({
      authenticate: (credential) =>
        credential.kind === 'non-human-credential' && credential.secret === secret
          ? agent
          : undefined,
      ceremony: async (request) => {
        ceremonies.push(request.method);
        return { kind: 'ceremony-result', method: request.method, payload: {} };
      },
      invoke: async (request) => {
        invoked.push(request.operation.operationId);
        return {
          revision: 'normalized-invocation-result.v1',
          kind: 'normalized-result',
          output: { kind: 'changed' },
          trace: trace(request.requestId ?? 'req_missing'),
        };
      },
      query: async (request) => {
        queried.push(request.queryKind);
        if (options.scoped === false) return missingScope(request.requestId);
        return {
          revision: 'normalized-invocation-result.v1',
          kind: 'normalized-result',
          output: request.queryKind === 'relay.status.read' ? relayStatus : channels,
          trace: trace(request.requestId),
        };
      },
    }),
    socketPath: paths.socketPath,
    secureContext: identity.secureContext,
  });
  cleanups.push(async () => {
    await listener.close();
    await rm(paths.root, { recursive: true, force: true });
  });
  const run = async (argv: readonly string[]) => {
    const captured = streams();
    const exitCode = await runIntegrationArgv(argv, {
      env: paths.env,
      platform: 'linux',
      stdin: secretStdin(''),
      stdinIsTTY: false,
      stdout: captured.stdout,
      stderr: captured.stderr,
      setExitCode: () => undefined,
    });
    const { out, err } = captured.text();
    return {
      exitCode,
      stdout: out,
      stderr: err,
      lines: out
        .split('\n')
        .filter((line) => line.length > 0)
        .map((line): unknown => JSON.parse(line)),
    };
  };
  return { run, queried, invoked, ceremonies };
};

describe('read-only status commands run as an agent with --credential', () => {
  it('prints relay status through the read-only query route, without a login or any invocation', async () => {
    const world = await agentWorld();

    const result = await world.run(['relay', 'status', '--credential', credentialName]);

    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.lines).toEqual([relayStatus]);
    expect(world.queried).toEqual(['relay.status.read']);
    expect(world.invoked).toEqual([]);
    expect(world.ceremonies).toEqual([]);
  });

  it.each([
    [['relay', 'devices', 'list'], { kind: 'devices', devices: channels.channels }],
    [['messaging', 'status'], channels],
  ])('prints %j from the channels read through the query route', async (argv, expected) => {
    const world = await agentWorld();

    const result = await world.run([...argv, '--credential', credentialName]);

    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.lines).toEqual([expected]);
    expect(world.queried).toEqual(['messaging.channels.read']);
    expect(world.invoked).toEqual([]);
    expect(world.ceremonies).toEqual([]);
  });

  it.each([
    [['relay', 'disable']],
    [['relay', 'devices', 'revoke', `mch_${'3'.repeat(32)}`]],
    [['messaging', 'telegram', 'disconnect']],
  ])(
    'refuses --credential on %j, which changes state, before it reaches the daemon',
    async (argv) => {
      const world = await agentWorld();

      const result = await world.run([...argv, '--credential', credentialName]);

      expect(result.exitCode).toBe(2);
      expect(result.stdout).toContain('error: unknown option.');
      expect(world.queried).toEqual([]);
      expect(world.invoked).toEqual([]);
      expect(world.ceremonies).toEqual([]);
    },
  );

  it.each([[['--secret-fd', '3']], [['--automation']]])(
    'refuses --credential beside %j, since an agent read takes no login passphrase',
    async (flags) => {
      const world = await agentWorld();

      const result = await world.run(['relay', 'status', '--credential', credentialName, ...flags]);

      expect(result.exitCode).toBe(2);
      expect(result.stdout).toContain(
        '--credential reads as an agent and takes no login passphrase, so it cannot run with an option that reads one.',
      );
      expect(world.queried).toEqual([]);
    },
  );

  it('names the credential and the setup step when its file is missing, and sends nothing', async () => {
    const world = await agentWorld({ writeCredential: false });

    const result = await world.run(['relay', 'status', '--credential', credentialName]);

    expect(result.exitCode).toBe(2);
    expect(result.stdout).toContain(
      'The agent credential grok-bot could not be read (missing). Run stendar mcp setup to write it again.',
    );
    expect(world.queried).toEqual([]);
    expect(world.ceremonies).toEqual([]);
  });

  it.each([[['relay', 'status']], [['relay', 'devices', 'list']], [['messaging', 'status']]])(
    'tells the agent on %j to set its credential up again with --scope when it lacks messaging:read',
    async (argv) => {
      const world = await agentWorld({ scoped: false });

      const result = await world.run([...argv, '--credential', credentialName]);

      expect(result.exitCode).toBe(2);
      expect(result.stdout).toContain(
        'The agent credential grok-bot lacks the scope messaging:read. Run stendar mcp setup again with --scope, and name messaging:read and every other scope the agent needs.',
      );
      expect(world.invoked).toEqual([]);
    },
  );

  it("tells the agent to run setup again on the agent's own computer, where setup grants messaging:read by default", async () => {
    const world = await agentWorld({ scoped: false, agentComputer: true });

    const result = await world.run(['relay', 'status', '--credential', credentialName]);

    expect(result.exitCode).toBe(2);
    expect(result.stdout).toContain(
      'The agent credential grok-bot lacks the scope messaging:read. Run stendar mcp setup to write it again.',
    );
  });

  it('checks the relay page through the read-only status query, which reports the relay off', async () => {
    const world = await agentWorld();

    const result = await world.run(['relay', 'check-page', '--credential', credentialName]);

    expect(result.exitCode).toBe(2);
    expect(result.lines).toEqual([{ kind: 'command-failed', code: 'RELAY_DISABLED' }]);
    expect(world.queried).toEqual(['relay.status.read']);
    expect(world.invoked).toEqual([]);
    expect(world.ceremonies).toEqual([]);
  });
});
