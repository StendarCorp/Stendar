import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { existsSync, lstatSync, readFileSync, rmSync, type Stats } from 'node:fs';
import { dirname, join } from 'node:path';

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { CREDENTIAL_ID_PATTERN, CREDENTIAL_SECRET_PREFIX } from '@stendar/control/contracts';
import { AGENT_REMOTE_TOKEN_PATTERN, AGENT_REMOTE_TOKEN_PREFIX } from '@stendar/control/lifecycle';
import { z } from 'zod';

import { failureDetail, reportedFailure } from '../failure-detail.js';
import { delay } from '../bounded-io.js';
import { inheritedProcessEnvironment } from '../process-environment.js';
import { phaseChildren, type ProductCommandResult } from '../product-command.js';
import { failed, localRuntimeBindings, verdict } from '../scenario-support.js';
import type { InvariantResult, ScenarioContext, ScenarioModule } from '../types.js';

const remoteName = 'grok-bot';
const listening = /listening on http:\/\/127\.0\.0\.1:(\d{1,5})\/mcp/u;
const startupBudgetMs = 15_000;
const stopGraceMs = 2_000;

const artifacts = {
  commands: 'mcp-remote-01-commands.json',
  probes: 'mcp-remote-02-probes.json',
  server: 'mcp-remote-03-server-stderr.log',
  service: 'mcp-remote-04-service-unit.txt',
  doctor: 'mcp-remote-05-doctor.json',
} as const;

export const mcpRemoteInvariants = [
  'mcp-remote-owner-only-token-file',
  'mcp-remote-token-reaches-daemon',
  'mcp-remote-rotate-replaces-token',
  'mcp-remote-revoke-cuts-access',
  'mcp-remote-service-unit-starts-server',
  'mcp-remote-doctor-lists-token',
  'mcp-remote-card-approvals-default-off',
] as const;

const capabilitiesSchema = z.object({
  outcome: z.literal('succeeded'),
  result: z.object({
    principal: z.object({ principalId: z.string().min(1), principalKind: z.literal('agent') }),
  }),
});

const tokenRecordSchema = z.object({ sha256: z.string(), expiresAt: z.string() });

const doctorPartsSchema = z.object({
  parts: z.array(
    z.object({ kind: z.string(), cause: z.string(), subjectLabel: z.string().optional() }),
  ),
});

const doctorEnvelopeSchema = z.object({ result: doctorPartsSchema });

type CommandRun = Pick<ProductCommandResult, 'status' | 'stdout' | 'stderr'>;

type Probe = number | { readonly error: string } | undefined;

const probeText = (probe: Probe): string =>
  typeof probe === 'object' ? probe.error : String(probe);

export interface McpRemoteObservation {
  readonly add: CommandRun;
  readonly rotate: CommandRun | undefined;
  readonly revoke: CommandRun | undefined;
  readonly tokenFile:
    | { readonly kind: 'absent' }
    | {
        readonly kind: 'present';
        readonly fileMode: number;
        readonly regularFile: boolean;
        readonly directoryMode: number;
        readonly contents: string;
      };
  readonly firstCall: unknown;
  readonly afterRotate: { readonly oldStatus: Probe; readonly newCall: unknown };
  readonly afterRevoke: {
    readonly status: Probe;
    readonly tokenFilePresent: boolean;
    readonly credentialFilePresent: boolean;
  };
  readonly serverLog: string;
  readonly serviceUnit: string | undefined;
  readonly doctor: CommandRun | undefined;
}

export const printedTokens = (stdout: string): readonly string[] =>
  stdout.split('\n').filter((line) => AGENT_REMOTE_TOKEN_PATTERN.test(line));

const digest = (token: string): string => createHash('sha256').update(token, 'utf8').digest('hex');

const reachedAsAgent = (call: unknown): boolean => capabilitiesSchema.safeParse(call).success;

const tokenFileFailures = (observed: McpRemoteObservation): string[] => {
  const failures: string[] = [];
  if (observed.add.status !== 0) {
    failures.push(`stendar mcp remote add ${remoteName} exited ${observed.add.status ?? 'null'}`);
  }
  const tokens = printedTokens(observed.add.stdout);
  if (tokens.length !== 1) failures.push(`add showed ${String(tokens.length)} tokens, not 1`);
  if (observed.add.stderr.includes(AGENT_REMOTE_TOKEN_PREFIX))
    failures.push('add wrote a token to stderr');
  const file = observed.tokenFile;
  if (file.kind === 'absent') return [...failures, 'add wrote no token file'];
  if (!file.regularFile) failures.push('the token path is not a regular file');
  if ((file.fileMode & 0o777) !== 0o600) {
    failures.push(`the token file mode is ${(file.fileMode & 0o777).toString(8)}, not 600`);
  }
  if ((file.directoryMode & 0o777) !== 0o700) {
    failures.push(
      `the agent-credentials directory mode is ${(file.directoryMode & 0o777).toString(8)}, not 700`,
    );
  }
  if (file.contents.includes(AGENT_REMOTE_TOKEN_PREFIX))
    failures.push('the token file holds the token');
  let parsed: unknown;
  try {
    parsed = JSON.parse(file.contents);
  } catch {
    parsed = undefined;
  }
  const record = tokenRecordSchema.safeParse(parsed);
  if (!record.success) return [...failures, 'the token file is not a token record'];
  const [token] = tokens;
  if (token === undefined || record.data.sha256 !== digest(token)) {
    failures.push("the token file's digest does not match the token add showed");
  }
  return failures;
};

const callText = (call: unknown): string => JSON.stringify(call ?? null);

const firstCallFailures = (observed: McpRemoteObservation): string[] =>
  reachedAsAgent(observed.firstCall)
    ? []
    : [
        `a stendar_capabilities call with the token did not reach the daemon as the agent: ${callText(observed.firstCall)}`,
      ];

const rotateFailures = (observed: McpRemoteObservation): string[] => {
  const rotate = observed.rotate;
  if (rotate === undefined) return ['rotate did not run'];
  const failures: string[] = [];
  if (rotate.status !== 0)
    failures.push(`stendar mcp remote rotate exited ${rotate.status ?? 'null'}`);
  const [oldToken] = printedTokens(observed.add.stdout);
  const tokens = printedTokens(rotate.stdout);
  if (tokens.length !== 1 || tokens[0] === oldToken) {
    failures.push('rotate did not show one new token');
  }
  if (observed.afterRotate.oldStatus !== 401) {
    failures.push(`the old token got ${probeText(observed.afterRotate.oldStatus)}, not 401`);
  }
  if (!reachedAsAgent(observed.afterRotate.newCall)) {
    failures.push(
      `the new token did not reach the daemon as the agent: ${callText(observed.afterRotate.newCall)}`,
    );
  }
  return failures;
};

const revokeFailures = (observed: McpRemoteObservation): string[] => {
  const revoke = observed.revoke;
  if (revoke === undefined) return ['revoke did not run'];
  const failures: string[] = [];
  if (revoke.status !== 0)
    failures.push(`stendar mcp remote revoke exited ${revoke.status ?? 'null'}`);
  if (observed.afterRevoke.status !== 401) {
    failures.push(`the token got ${probeText(observed.afterRevoke.status)} after revoke, not 401`);
  }
  if (observed.afterRevoke.tokenFilePresent) failures.push('revoke left the token file');
  if (observed.afterRevoke.credentialFilePresent) failures.push('revoke left the credential file');
  if (observed.serverLog.includes(AGENT_REMOTE_TOKEN_PREFIX))
    failures.push('the server logged a token');
  return failures;
};

const serviceFailures = (observed: McpRemoteObservation): string[] => {
  const unit = observed.serviceUnit;
  if (unit === undefined) return ['add --service wrote no systemd user unit'];
  const failures: string[] = [];
  const execStart = unit.split('\n').find((line) => line.startsWith('ExecStart='));
  if (
    execStart === undefined ||
    !/^ExecStart=\S*\/stendar-mcp-http --credential grok-bot --allowed-host agent\.example\.com$/u.test(
      execStart,
    )
  ) {
    failures.push(
      `the unit's ExecStart does not start the server for ${remoteName}: ${execStart ?? 'none'}`,
    );
  }
  if (!unit.includes('Environment=STENDAR_LOCAL_RUNTIME_CONFIG_DIR=')) {
    failures.push("the unit does not pass the run's config directory");
  }
  if (unit.includes(AGENT_REMOTE_TOKEN_PREFIX) || unit.includes(CREDENTIAL_SECRET_PREFIX)) {
    failures.push('the unit holds a secret');
  }
  if (!observed.add.stderr.includes('Stendar starts nothing itself.')) {
    failures.push('add did not say that it starts nothing itself');
  }
  if (observed.revoke?.stderr.includes('still starts stendar-mcp-http for grok-bot') !== true) {
    failures.push('revoke did not name the unit that still starts the server');
  }
  return failures;
};

const printedJson = (
  stdout: string,
): { readonly kind: 'json'; readonly value: unknown } | { readonly kind: 'not-json' } => {
  try {
    return { kind: 'json', value: JSON.parse(stdout) };
  } catch {
    return { kind: 'not-json' };
  }
};

const doctorPartsOf = (stdout: string) => {
  const printed = printedJson(stdout);
  if (printed.kind === 'not-json') return undefined;
  return (
    doctorPartsSchema.safeParse(printed.value).data ??
    doctorEnvelopeSchema.safeParse(printed.value).data?.result
  )?.parts;
};

const doctorFailures = (observed: McpRemoteObservation): string[] => {
  if (observed.doctor === undefined) return ['doctor did not run'];
  const parts = doctorPartsOf(observed.doctor.stdout);
  if (parts === undefined) return ['doctor printed no report'];
  const rows = parts.filter((part) => part.kind === 'remote_token');
  const listed = rows.some(
    (part) =>
      part.cause === 'remote_token_active' &&
      part.subjectLabel?.startsWith(`${remoteName}: token until `) === true &&
      /, credential ncr_[0-9a-f]{32} until \d{4}-\d{2}-\d{2}$/u.test(part.subjectLabel),
  );
  return listed
    ? []
    : [`doctor did not list ${remoteName}'s active token: ${JSON.stringify(rows)}`];
};

const cardApprovalsOffPrefix = `Card approvals are off for ${remoteName}, so a card answer from its app decides nothing. To turn them on, run: `;

const namesTurnOnCommand = (stderr: string): boolean =>
  stderr.split('\n').some((line) => {
    if (!line.startsWith(cardApprovalsOffPrefix)) return false;
    const words = line.slice(cardApprovalsOffPrefix.length).split(' ');
    const [program, group, command, credentialId, flag] = words;
    return (
      words.length === 5 &&
      program === 'stendar' &&
      group === 'credential' &&
      command === 'card-approvals' &&
      CREDENTIAL_ID_PATTERN.test(credentialId ?? '') &&
      flag === '--on'
    );
  });

const cardApprovalsFailures = (observed: McpRemoteObservation): string[] => {
  const failures: string[] = [];
  if (!namesTurnOnCommand(observed.add.stderr)) {
    failures.push(`add did not say that card approvals are off for ${remoteName}`);
  }
  if (observed.doctor === undefined) return [...failures, 'doctor did not run'];
  const parts = doctorPartsOf(observed.doctor.stdout);
  if (parts === undefined) return [...failures, 'doctor printed no report'];
  const rows = parts.filter((part) => part.kind === 'agent_card_approvals');
  const off = rows.some(
    (part) =>
      part.cause === 'agent_card_approvals_off' &&
      part.subjectLabel === `${remoteName}: card approvals off`,
  );
  return off
    ? failures
    : [
        ...failures,
        `doctor did not list card approvals off for ${remoteName}: ${JSON.stringify(rows)}`,
      ];
};

export const mcpRemoteResults = (observed: McpRemoteObservation): readonly InvariantResult[] => [
  verdict('mcp-remote-owner-only-token-file', tokenFileFailures(observed)),
  verdict('mcp-remote-token-reaches-daemon', firstCallFailures(observed)),
  verdict('mcp-remote-rotate-replaces-token', rotateFailures(observed)),
  verdict('mcp-remote-revoke-cuts-access', revokeFailures(observed)),
  verdict('mcp-remote-service-unit-starts-server', serviceFailures(observed)),
  verdict('mcp-remote-doctor-lists-token', doctorFailures(observed)),
  verdict('mcp-remote-card-approvals-default-off', cardApprovalsFailures(observed)),
];

const notReached = (detail: string): readonly InvariantResult[] =>
  mcpRemoteInvariants.map((id) => failed(id, detail));

const observedTokenFile = (path: string): McpRemoteObservation['tokenFile'] => {
  if (!existsSync(path)) return { kind: 'absent' };
  const stats = lstatSync(path);
  return {
    kind: 'present',
    fileMode: stats.mode,
    regularFile: stats.isFile(),
    directoryMode: lstatSync(dirname(path)).mode,
    contents: stats.isFile() ? readFileSync(path, 'utf8') : '',
  };
};

const withoutTokens = (run: CommandRun): CommandRun => ({
  status: run.status,
  stdout: run.stdout
    .split('\n')
    .filter((line) => !AGENT_REMOTE_TOKEN_PATTERN.test(line))
    .join('\n'),
  stderr: run.stderr,
});

interface RunningServer {
  readonly url: URL;
  readonly log: () => string;
  readonly stop: () => Promise<void>;
}

const startServer = async (input: {
  readonly launcher: string;
  readonly env: NodeJS.ProcessEnv;
  readonly cwd: string;
  readonly signal: AbortSignal;
}): Promise<RunningServer> => {
  const phase = phaseChildren.getStore();
  const signal = phase ? AbortSignal.any([input.signal, phase.signal]) : input.signal;
  signal.throwIfAborted();
  const child: ChildProcessWithoutNullStreams = spawn(
    input.launcher,
    ['--credential', remoteName, '--listen', '127.0.0.1:0'],
    { cwd: input.cwd, env: input.env, stdio: ['pipe', 'pipe', 'pipe'] },
  );
  let log = '';
  const exited = new Promise<'exited'>((done) => {
    child.once('close', () => done('exited'));
  });
  const shutdown = async () => {
    if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) {
      await exited;
      return;
    }
    child.kill('SIGTERM');
    const grace = new AbortController();
    const outcome = await Promise.race([
      exited,
      delay(stopGraceMs, grace.signal).then(() => 'waiting' as const),
    ]);
    grace.abort();
    if (outcome === 'exited') return;
    child.kill('SIGKILL');
    await exited;
  };
  let stopping: Promise<void> | undefined;
  const stop = () => (stopping ??= shutdown());
  phase?.children.add({ close: stop, pids: () => [child.pid] });
  const listener = addAbortListener(signal, () => {
    void stop().catch(() => undefined);
  });
  void exited.then(() => listener[Symbol.dispose]());
  const errored = new Promise<Error>((done) => {
    child.once('error', done);
  });
  const listened = new Promise<URL>((done) => {
    child.stderr.on('data', (chunk: Buffer) => {
      log += chunk.toString('utf8');
      const port = listening.exec(log)?.[1];
      if (port !== undefined) done(new URL(`http://127.0.0.1:${port}/mcp`));
    });
  });
  child.stdout.resume();
  const budget = new AbortController();
  const outcome = await Promise.race([
    listened,
    errored,
    exited,
    delay(startupBudgetMs, AbortSignal.any([budget.signal, signal])).then(() =>
      signal.aborted ? ('interrupted' as const) : ('timeout' as const),
    ),
  ]);
  budget.abort();
  if (outcome instanceof URL) return { url: outcome, log: () => log, stop };
  await stop();
  if (outcome instanceof Error)
    throw reportedFailure('stendar-mcp-http could not start', { cause: outcome });
  const status = child.exitCode;
  const exit = status === null ? 'ended without an exit code' : 'exited ' + String(status);
  const detail = 'stendar-mcp-http ' + exit + ' before it listened';
  const reason =
    outcome === 'interrupted'
      ? 'stendar-mcp-http startup was interrupted. '
      : outcome === 'timeout'
        ? 'stendar-mcp-http startup timed out. '
        : '';
  throw reportedFailure(reason + detail, { cause: log }, status);
};

const capabilitiesCall = async (url: URL, token: string | undefined): Promise<unknown> => {
  if (token === undefined) return undefined;
  const client = new Client({ name: 'verify-stendar-mcp-remote', version: '0.0.0' });
  try {
    await client.connect(
      new StreamableHTTPClientTransport(url, {
        requestInit: { headers: { authorization: `Bearer ${token}` } },
      }),
    );
    const result = await client.callTool({ name: 'stendar_capabilities', arguments: {} });
    return result.isError === true
      ? { isError: true, content: result.content }
      : result.structuredContent;
  } catch (cause) {
    return { error: String(cause) };
  } finally {
    await client.close().catch(() => undefined);
  }
};

const initializeBody = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'verify-stendar-mcp-remote', version: '0.0.0' },
  },
});

const statusWith = async (url: URL, token: string | undefined): Promise<Probe> => {
  if (token === undefined) return undefined;
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: initializeBody,
    });
    await response.body?.cancel();
    return response.status;
  } catch (cause) {
    return { error: String(cause) };
  }
};

const mutation = async (context: ScenarioContext): Promise<readonly InvariantResult[]> => {
  const release = context.installedRelease;
  if (release === undefined) return notReached('the run named no installed release');
  const home = dirname(dirname(release.bin));
  if (join(home, '.local', 'bin') !== release.bin) {
    return notReached('the installed release is not in the .local/bin directory of a home');
  }
  const bindings = localRuntimeBindings({
    scratchRoot: context.scratchRoot,
    startupNonce: context.startupNonce,
  });
  const cli = (args: readonly string[]) =>
    context.runProductWithInput({
      command: context.cli.command,
      args: [...context.cli.args, 'mcp', 'remote', ...args, '--automation'],
      environment: { ...bindings, HOME: home },
      input: `${context.passphrase}\n`,
    });
  const credentialDirectory = join(context.scratchRoot, 'config', 'agent-credentials');
  const tokenPath = join(credentialDirectory, `${remoteName}.remote-token`);
  const credentialPath = join(credentialDirectory, `${remoteName}.credential`);
  const unitPath = join(
    home,
    '.config',
    'systemd',
    'user',
    `stendar-mcp-http-${remoteName}.service`,
  );

  if (lstatSync(unitPath, { throwIfNoEntry: false }))
    return notReached('The MCP service unit already exists');
  const failures: string[] = [];
  let server: RunningServer | undefined;
  let observation: McpRemoteObservation | undefined;
  let createdUnit: Stats | undefined;
  try {
    const add = await cli([
      'add',
      remoteName,
      '--output-fd',
      '1',
      '--allowed-host',
      'agent.example.com',
      '--service',
    ]).finally(() => {
      createdUnit = lstatSync(unitPath, { throwIfNoEntry: false });
    });
    for (const token of printedTokens(add.stdout)) context.rememberSecret(token);
    const tokenFile = observedTokenFile(tokenPath);
    const serviceUnit = createdUnit?.isFile() === true ? readFileSync(unitPath, 'utf8') : undefined;
    const doctor = await context.runProductWithInput({
      command: context.cli.command,
      args: [...context.cli.args, 'doctor', '--automation'],
      environment: { ...bindings, HOME: home },
      input: `${context.passphrase}\n`,
    });
    server = await startServer({
      launcher: join(release.bin, 'stendar-mcp-http'),
      cwd: context.root,
      env: {
        ...inheritedProcessEnvironment(),
        HOME: home,
        STENDAR_LOCAL_RUNTIME_CONFIG_DIR: bindings.STENDAR_LOCAL_RUNTIME_CONFIG_DIR,
        STENDAR_LOCAL_RUNTIME_STATE_DIR: bindings.STENDAR_LOCAL_RUNTIME_STATE_DIR,
      },
      signal: context.signal,
    });
    const [firstToken] = printedTokens(add.stdout);
    const firstCall = await capabilitiesCall(server.url, firstToken);
    const rotate = await cli(['rotate', remoteName, '--output-fd', '1']);
    for (const token of printedTokens(rotate.stdout)) context.rememberSecret(token);
    const [newToken] = printedTokens(rotate.stdout);
    const afterRotate = {
      oldStatus: await statusWith(server.url, firstToken),
      newCall: await capabilitiesCall(server.url, newToken),
    };
    const revoke = await cli(['revoke', remoteName]);
    const afterRevoke = {
      status: await statusWith(server.url, newToken),
      tokenFilePresent: existsSync(tokenPath),
      credentialFilePresent: existsSync(credentialPath),
    };
    observation = {
      add,
      rotate,
      revoke,
      tokenFile,
      firstCall,
      afterRotate,
      afterRevoke,
      serverLog: server.log(),
      serviceUnit,
      doctor,
    };
  } catch (error) {
    const detail = failureDetail(
      error,
      context.signal.aborted
        ? 'MCP remote verification was interrupted'
        : 'stendar-mcp-http could not be driven',
    );
    failures.push(detail);
    try {
      context.writeEvidence(artifacts.server, server?.log() ?? detail);
    } catch (cause) {
      failures.push(failureDetail(cause, 'The verifier could not write the MCP server log'));
    }
  } finally {
    try {
      await server?.stop();
    } catch {
      failures.push('The verifier could not confirm MCP server shutdown');
    }
    const removalFailed = (cause?: unknown) => {
      const failure = reportedFailure('The verifier could not remove the MCP service unit', {
        cause,
      });
      phaseChildren.getStore()?.unconfirmedCleanup(failure);
      failures.push(failure.message);
    };
    try {
      const remaining = lstatSync(unitPath, { throwIfNoEntry: false });
      if (remaining) {
        if (
          createdUnit?.isFile() === true &&
          remaining.dev === createdUnit.dev &&
          remaining.ino === createdUnit.ino
        )
          rmSync(unitPath, { force: true });
        else removalFailed();
      }
    } catch (cause) {
      removalFailed(cause);
    }
  }
  if (!observation || failures.length) return notReached(failures.join('. '));
  context.writeEvidence(
    artifacts.commands,
    JSON.stringify({
      add: withoutTokens(observation.add),
      rotate: observation.rotate === undefined ? null : withoutTokens(observation.rotate),
      revoke: observation.revoke ?? null,
    }),
  );
  context.writeEvidence(
    artifacts.probes,
    JSON.stringify({
      firstCall: observation.firstCall ?? null,
      afterRotate: observation.afterRotate,
      afterRevoke: observation.afterRevoke,
    }),
  );
  context.writeEvidence(artifacts.server, observation.serverLog);
  context.writeEvidence(artifacts.service, observation.serviceUnit ?? '');
  context.writeEvidence(artifacts.doctor, observation.doctor?.stdout ?? '');
  return mcpRemoteResults(observation);
};

export const mcpRemoteScenario: ScenarioModule = {
  name: 'mcp-remote',
  invariantIds: mcpRemoteInvariants,
  prerequisites: ['daemon-and-doctor'],
  applicability: {
    local: true,
    ci: ['ubuntu'],
    build: 'installed',
    platforms: ['linux'],
    terminal: 'none',
  },
  artifacts: Object.values(artifacts),
  ownedProcess: 'runner-daemon',
  daemon: { kind: 'production-entry' },
  phases: { mutation },
};
