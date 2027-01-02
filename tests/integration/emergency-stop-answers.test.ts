import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { text } from 'node:stream/consumers';
import { writeEnrollmentClient } from '@stendar/client-protocol/installation';
import { OperationIdSchema } from '@stendar/control/contracts/domain-envelopes';
import { lookUntil } from '@stendar/control/resources/wait';
import type Database from 'better-sqlite3-multiple-ciphers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PhoneStopIdSchema } from '../../harness/paired-phone-protocol/src/index.ts';
import { locateInstallationEndpoint } from '../../interfaces/cli/src/integration/endpoints.ts';
import { openMcpStdioSession } from '../../tooling/verify-stendar/src/mcp-stdio-client.ts';
import {
  closePhoneSockets,
  connectPairedPhoneUntilServed,
  startVerifierRelay,
  type PairedMailbox,
  type VerifierRelay,
} from '../../tooling/verify-stendar/src/paired-phone-harness.ts';
import { inheritedProcessEnvironment } from '../../tooling/verify-stendar/src/process-environment.ts';
import { phoneThroughPairing } from '../../tooling/verify-stendar/src/scenarios/paired-phone.ts';
import {
  agentPrincipalId,
  authenticateHuman,
  baseVenueConfiguration,
  enrollmentPassphrase,
  exchangeAgentScopes,
  invokeOperation,
  invokeSecret,
  issueAgentCredential,
  loginHuman,
  outputOf,
  pinnedClient,
  proposeBuy,
  recordOf,
  removeTemporaryLayouts,
  repositoryRoot,
  requestAndAccept,
  startVerificationDaemon,
  stopDaemon,
  temporaryLayout,
  textField,
  waitForAction,
  type HumanSession,
  type RunningDaemon,
} from './exchange-lifecycle-harness.ts';

const caseMilliseconds = 120_000;
const stopOperation = 'authority.emergency.stop';
const openDatabase = createRequire(path.join(repositoryRoot, 'apps/local-runtime/package.json'))(
  'better-sqlite3-multiple-ciphers',
) as typeof Database;

interface Agent {
  readonly secret: string;
  readonly principalId: string;
}

interface Installation {
  readonly layout: ReturnType<typeof temporaryLayout>;
  readonly humanId: string;
  readonly terminalAgent: Agent;
  readonly toolAgent: Agent;
  readonly mailbox: PairedMailbox;
}

const layout = temporaryLayout();
const databasePath = path.join(layout.stateDirectory, 'product.sqlite');
let relay: VerifierRelay;
let installation: Installation;

type Said = 'recorded' | 'nothing recorded' | 'may be in force';

const inDatabase = <Value>(use: (database: Database.Database) => Value): Value => {
  const database = new openDatabase(databasePath);
  try {
    return use(database);
  } finally {
    database.close();
  }
};

const storedStops = (): readonly unknown[] =>
  inDatabase((database) =>
    database
      .prepare(
        "SELECT id AS restrictionId, scope_key AS scopeKey FROM stendar_authority_emergency_restrictions WHERE event = 'stop' ORDER BY sequence",
      )
      .all(),
  );

const withDaemon = async <Value>(use: (daemon: RunningDaemon) => Promise<Value>) => {
  const daemon = await startVerificationDaemon({
    layout,
    venueConfiguration: baseVenueConfiguration(),
    entry: 'built',
  });
  try {
    return await use(daemon);
  } finally {
    await stopDaemon(daemon);
  }
};

const asHuman = async (
  daemon: RunningDaemon,
  human: HumanSession,
  operationId: string,
  input: unknown,
  envelope: { readonly idempotencyKey?: string; readonly requestId?: string } = {},
) =>
  outputOf(
    await invokeOperation(
      daemon,
      human.privateKey,
      human.session,
      operationId,
      input,
      `stop-answers-${randomUUID()}`,
      envelope,
    ),
  );

const newAgent = async (daemon: RunningDaemon, human: HumanSession): Promise<Agent> => {
  const secret = await issueAgentCredential({ daemon, human, scopes: exchangeAgentScopes });
  return { secret, principalId: await agentPrincipalId({ daemon, secret }) };
};

const pairedPhone = async (daemon: RunningDaemon, human: HumanSession): Promise<PairedMailbox> => {
  await asHuman(daemon, human, 'relay.enable', {
    relay: { kind: 'user-operated', url: relay.url },
  });
  const started = await asHuman(daemon, human, 'relay.pairing.start', { name: 'test phone' });
  const pairingId = textField(started, 'pairingId');
  const pairingUntil = async (kind: 'awaiting_code' | 'paired') => {
    const read = await lookUntil(
      () => asHuman(daemon, human, 'relay.pairing.read', { pairingId }),
      (seen) => seen?.kind === kind || seen?.kind === 'ended' || seen?.kind === 'unknown',
      { within: 30_000, pause: 100 },
    );
    if (read?.kind !== kind) throw new Error(`the pairing ended ${JSON.stringify(read)}`);
    return read;
  };
  const paired = await phoneThroughPairing({
    link: textField(started, 'link'),
    code: pairingUntil('awaiting_code').then((read) => textField(read, 'code')),
    relayUrl: relay.url,
    waiting: () => true,
    signal: AbortSignal.timeout(caseMilliseconds),
  });
  if (paired.kind !== 'served') throw new Error(`no phone was paired ${JSON.stringify(paired)}`);
  await pairingUntil('paired');
  paired.phone.socket.close();
  return paired.mailbox;
};

const stopsInForce = async (daemon: RunningDaemon): Promise<readonly unknown[]> => {
  const human = await loginHuman(daemon, installation.humanId);
  const listed = await asHuman(daemon, human, 'authority.emergency.list', {});
  if (!Array.isArray(listed?.restrictions)) throw new Error('the daemon listed no stops');
  return listed.restrictions as readonly unknown[];
};

interface WaitingAction {
  readonly agent: Agent;
  readonly actionId: string;
}

const waitingWork = async (daemon: RunningDaemon): Promise<readonly WaitingAction[]> => {
  const waiting: WaitingAction[] = [];
  for (const agent of [installation.terminalAgent, installation.toolAgent]) {
    const proposed = await proposeBuy({ daemon, secret: agent.secret, quantity: '1' });
    waiting.push({ agent, actionId: textField(proposed.action, 'id') });
  }
  return waiting;
};

const statesOf = (daemon: RunningDaemon, waiting: readonly WaitingAction[]) =>
  Promise.all(
    waiting.map(async ({ agent, actionId }) => {
      const read = await invokeSecret(daemon, agent.secret, 'action.read', { actionId });
      const action = recordOf(outputOf(read)?.action);
      return {
        id: action?.id,
        state: action?.state,
        version: action?.version,
        terminalCause: action?.terminalCause,
      };
    }),
  );

const stillWaiting = (waiting: readonly WaitingAction[]) =>
  waiting.map(({ actionId }) => ({
    id: actionId,
    state: 'awaiting_approval',
    terminalCause: null,
  }));

interface Terminal {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

const atTerminal = async (
  env: NodeJS.ProcessEnv,
  argv: readonly string[],
  secret: string,
): Promise<Terminal> => {
  const child = spawn(
    process.execPath,
    [path.join(repositoryRoot, 'interfaces/cli/dist/bin/stendar.js'), ...argv, '--secret-fd', '3'],
    { cwd: repositoryRoot, env, stdio: ['ignore', 'pipe', 'pipe', 'pipe'] },
  );
  const [, output, errors, input] = child.stdio;
  if (output === null || errors === null || !(input instanceof Writable))
    throw new Error('the command has no output or no secret descriptor');
  input.on('error', () => undefined);
  input.end(`${secret}\n`);
  const [stdout, stderr] = await Promise.all([text(output), text(errors), once(child, 'close')]);
  return { code: child.exitCode, stdout, stderr };
};

const saidAtTerminal = ({ code, stderr }: Terminal): Said => {
  if (code === 0) return 'recorded';
  if (code === 2 && stderr.includes('Stendar could not record this stop'))
    return 'nothing recorded';
  if (code === 6 && stderr.includes('so it may be in force')) return 'may be in force';
  throw new Error(`the command exited ${String(code)} and said ${stderr}`);
};

const selfScope = ({ principalId }: Agent) => ({
  kind: 'self',
  principalKind: 'agent',
  principalId,
});

const invokeStop = async (
  daemon: RunningDaemon,
  env: NodeJS.ProcessEnv,
  agent: Agent,
): Promise<Terminal> => {
  const described = await pinnedClient(daemon, {
    kind: 'non-human-credential',
    secret: agent.secret,
  }).describe(OperationIdSchema.parse(stopOperation));
  if (described.kind !== 'operation-described') throw new Error('the stop is not described');
  const { contractVersion, inputDigest, outputDigest, contractDigest } = described.contract;
  const key = `stop-${randomUUID()}`;
  const input = { idempotencyKey: key, callerRequestId: key, scope: selfScope(agent) };
  return atTerminal(
    env,
    [
      'invoke',
      stopOperation,
      ...['--input', JSON.stringify(input)],
      ...['--contract-version', String(contractVersion), '--input-digest', inputDigest],
      ...['--output-digest', outputDigest, '--contract-digest', contractDigest],
      ...['--idempotency-key', key, '--request-id', key],
    ],
    agent.secret,
  );
};

type Surface = (daemon: RunningDaemon, env: NodeJS.ProcessEnv) => Promise<Said>;

const surfaces = {
  'stendar emergency stop': async (_daemon, env) =>
    saidAtTerminal(
      await atTerminal(
        env,
        ['emergency', 'stop', '--scope', 'global', '--automation'],
        enrollmentPassphrase,
      ),
    ),
  'stendar invoke': async (daemon, env) =>
    saidAtTerminal(await invokeStop(daemon, env, installation.terminalAgent)),
  stendar_emergency_stop: async (_daemon, env) => {
    const session = await openMcpStdioSession({
      command: process.execPath,
      args: [path.join(repositoryRoot, 'ai/mcp/dist/bin/stdio.js'), '--credential', 'tool-agent'],
      cwd: repositoryRoot,
      env,
      protocol: '2025-06-18',
      stderrPath: path.join(layout.root, 'mcp-stderr.log'),
      signal: AbortSignal.timeout(caseMilliseconds),
    });
    try {
      const { structuredContent } = await session.callTool({
        name: 'stendar_emergency_stop',
        arguments: {
          idempotencyKey: `stop-${randomUUID()}`,
          scope: selfScope(installation.toolAgent),
        },
      });
      const answer = JSON.stringify(structuredContent);
      const outcome = recordOf(structuredContent)?.outcome;
      if (outcome === 'succeeded') return 'recorded';
      if (outcome === 'refused' && answer.includes('Stendar could not record this stop'))
        return 'nothing recorded';
      if (outcome === 'lost' && answer.includes('so it may be in force')) return 'may be in force';
      throw new Error(`the tool answered ${answer}`);
    } finally {
      await session.close();
    }
  },
  'paired phone': async () => {
    const connected = await connectPairedPhoneUntilServed(
      installation.mailbox,
      AbortSignal.timeout(caseMilliseconds),
    );
    if (connected.kind !== 'connected') throw new Error(`no phone ${JSON.stringify(connected)}`);
    const answered = await connected.phone.request({
      version: 1,
      type: 'emergency-stop',
      requestId: 'r1',
      stopId: PhoneStopIdSchema.parse(randomBytes(32).toString('base64url')),
    });
    connected.phone.socket.close();
    const message = answered.kind === 'message' ? answered.message : undefined;
    if (message?.type === 'stopped') return 'recorded';
    if (message?.type === 'error' && message.code === 'nothing-recorded') return 'nothing recorded';
    if (message?.type === 'error' && message.code === 'unavailable') return 'may be in force';
    throw new Error(`the phone was answered ${JSON.stringify(answered)}`);
  },
} satisfies Record<string, Surface>;

const environment = (stateDirectory = layout.stateDirectory) => ({
  ...inheritedProcessEnvironment(),
  ...layout.env,
  STENDAR_LOCAL_RUNTIME_STATE_DIR: stateDirectory,
});

beforeAll(async () => {
  relay = await startVerifierRelay();
  installation = await withDaemon(async (daemon) => {
    const human = await authenticateHuman(daemon, 'global');
    await requestAndAccept({
      daemon,
      human,
      proposal: {
        kind: 'grant_emergency_authority',
        capability: 'stop',
        scope: { kind: 'global' },
      },
    });
    const earlier = `stop-${randomUUID()}`;
    await asHuman(
      daemon,
      human,
      stopOperation,
      {
        idempotencyKey: earlier,
        callerRequestId: earlier,
        scope: { kind: 'connector', bindingId: 'binding-earlier' },
      },
      { idempotencyKey: earlier, requestId: earlier },
    );
    const toolAgent = await newAgent(daemon, human);
    const credentials = path.join(layout.configDirectory, 'agent-credentials');
    mkdirSync(credentials, { mode: 0o700 });
    writeFileSync(path.join(credentials, 'tool-agent.credential'), `${toolAgent.secret}\n`, {
      mode: 0o600,
    });
    writeEnrollmentClient(layout.configDirectory, {
      version: 'enrollment-client.v1',
      humanId: human.humanId,
    });
    return {
      layout,
      humanId: human.humanId,
      terminalAgent: await newAgent(daemon, human),
      toolAgent,
      mailbox: await pairedPhone(daemon, human),
    };
  });
}, caseMilliseconds);

afterAll(async () => {
  closePhoneSockets();
  await relay.stop();
  removeTemporaryLayouts();
});

const whileRecordsFail = async <Value>(
  ending: 'ABORT' | 'ROLLBACK',
  use: () => Promise<Value>,
): Promise<Value> => {
  inDatabase((database) =>
    database.exec(
      `CREATE TRIGGER failing_record BEFORE INSERT ON stendar_audit_records BEGIN SELECT RAISE(${ending}, 'injected storage fault'); END`,
    ),
  );
  try {
    return await use();
  } finally {
    inDatabase((database) => database.exec('DROP TRIGGER failing_record'));
  }
};

const losingTheAnswerToAStop = async <Answer>(
  daemon: RunningDaemon,
  use: (env: NodeJS.ProcessEnv) => Promise<Answer>,
): Promise<Answer> => {
  const stateDirectory = mkdtempSync(path.join(tmpdir(), 'stop-answers-'));
  const env = environment(stateDirectory);
  const endpoint = locateInstallationEndpoint({ platform: process.platform, env });
  if (endpoint.kind !== 'located') throw new Error('the route has no socket path');
  const before = storedStops().length;
  let lost = false;
  const route = createServer((client) => {
    const runtime = connect(daemon.runtimeSocket);
    const cut = () => {
      client.destroy();
      runtime.destroy();
    };
    client.on('error', cut).on('close', cut).pipe(runtime);
    runtime.on('error', cut).on('close', cut);
    runtime.on('data', (chunk: Buffer) => {
      if (lost || storedStops().length === before) {
        client.write(chunk);
        return;
      }
      lost = true;
      cut();
    });
  });
  mkdirSync(path.dirname(endpoint.socketPath), { recursive: true, mode: 0o700 });
  route.listen(endpoint.socketPath);
  await once(route, 'listening');
  chmodSync(endpoint.socketPath, 0o600);
  try {
    const said = await use(env);
    expect(lost).toBe(true);
    return said;
  } finally {
    route.close();
    rmSync(stateDirectory, { recursive: true, force: true });
  }
};

const stoppedScopes = () => [...new Set(Object.keys(surfaces).map(scopeStoppedBy))].toSorted();

const scopesSince = (before: readonly unknown[], after: readonly unknown[]) => {
  const known = before.map((stop) => textField(stop, 'restrictionId'));
  return after
    .filter((stop) => !known.includes(textField(stop, 'restrictionId')))
    .map((stop) => textField(stop, 'scopeKey'));
};

const scopesInThePrintedCheck = async ({ stderr }: Terminal, { secret }: Agent) => {
  const describing = /stendar (describe \S+)/u.exec(stderr)?.[1];
  const querying = /stendar (query \S+(?: --\S+ <[^>]+>)*)/u.exec(stderr)?.[1];
  if (describing === undefined || querying === undefined)
    throw new Error(`no check was printed in ${stderr}`);
  const described = await atTerminal(environment(), describing.split(' '), secret);
  const contract = recordOf(recordOf(recordOf(JSON.parse(described.stdout))?.result)?.contract);
  const listed = await atTerminal(
    environment(),
    querying
      .replace('<version>', String(contract?.contractVersion))
      .replace('<contract-digest>', String(contract?.contractDigest))
      .split(' '),
    secret,
  );
  if (listed.code !== 0) throw new Error(`the check exited ${listed.code} ${listed.stderr}`);
  const restrictions = outputOf(recordOf(JSON.parse(listed.stdout))?.result)?.restrictions;
  return (restrictions as readonly unknown[]).map((stop) => textField(stop, 'scopeKey'));
};

const scopeStoppedBy = (surface: string): string => {
  switch (surface) {
    case 'stendar invoke':
      return `self:agent:${installation.terminalAgent.principalId}`;
    case 'stendar_emergency_stop':
      return `self:agent:${installation.toolAgent.principalId}`;
    default:
      return 'global';
  }
};

const sendingEach = async (
  through: Readonly<Record<string, Surface>>,
  send: (surface: Surface) => Promise<Said>,
) => {
  const sent: { readonly surface: string; readonly said: Said; readonly stored: string[] }[] = [];
  for (const [surface, stop] of Object.entries(through)) {
    const before = storedStops();
    const said = await send(stop);
    sent.push({ surface, said, stored: scopesSince(before, storedStops()) });
  }
  return sent;
};

const eachStoringItsOwnStop = (through: Readonly<Record<string, Surface>>, said: Said) =>
  Object.keys(through).map((surface) => ({ surface, said, stored: [scopeStoppedBy(surface)] }));

describe('integration: what a user reads after a stop agrees with what is in force after a restart', () => {
  const unrecorded = async (
    ending: Parameters<typeof whileRecordsFail>[0],
    through: Readonly<Record<string, Surface>>,
  ) => {
    const { before, waiting, states, sent } = await withDaemon(async (daemon) => {
      const work = await waitingWork(daemon);
      return {
        before: await stopsInForce(daemon),
        waiting: work,
        states: await statesOf(daemon, work),
        sent: await whileRecordsFail(ending, () =>
          sendingEach(through, (stop) => stop(daemon, environment())),
        ),
      };
    });
    const restarted = await withDaemon(async (daemon) => ({
      after: await stopsInForce(daemon),
      statesAfter: await statesOf(daemon, waiting),
    }));
    return { before, waiting, states, sent, ...restarted };
  };

  it(
    'says that nothing was recorded, and after the restart only the earlier stop is in force and every action still waits',
    async () => {
      const seen = await unrecorded('ABORT', surfaces);

      expect(seen.sent).toEqual(
        Object.keys(surfaces).map((surface) => ({
          surface,
          said: 'nothing recorded',
          stored: [],
        })),
      );
      expect(seen.before).toMatchObject([{ scopeKey: 'connector:binding-earlier' }]);
      expect(seen.after).toEqual(seen.before);
      expect(seen.states).toMatchObject(stillWaiting(seen.waiting));
      expect(seen.statesAfter).toEqual(seen.states);
    },
    caseMilliseconds,
  );

  it.each(Object.entries<Surface>(surfaces))(
    '%s says that the stop may be in force when the database ended the write, and the restart shows that it is not and that every action still waits',
    async (surface, send) => {
      const seen = await unrecorded('ROLLBACK', { [surface]: send });

      expect(seen.sent).toEqual([{ surface, said: 'may be in force', stored: [] }]);
      expect(seen.before).toMatchObject([{ scopeKey: 'connector:binding-earlier' }]);
      expect(seen.after).toEqual(seen.before);
      expect(seen.states).toMatchObject(stillWaiting(seen.waiting));
      expect(seen.statesAfter).toEqual(seen.states);
    },
    caseMilliseconds,
  );

  it(
    'says that a stop may be in force when its answer is lost, and that a recorded stop is recorded, and the restart shows both in force and the waiting actions cancelled',
    async () => {
      const { 'paired phone': _phone, ...throughTheRoute } = surfaces;
      const first = await withDaemon(async (daemon) => ({
        waiting: await waitingWork(daemon),
        before: await stopsInForce(daemon),
        sent: await sendingEach(throughTheRoute, (stop) =>
          losingTheAnswerToAStop(daemon, (env) => stop(daemon, env)),
        ),
      }));
      const second = await withDaemon(async (daemon) => ({
        before: await stopsInForce(daemon),
        cancelled: await Promise.all(
          first.waiting.map(({ agent, actionId }) =>
            waitForAction({ daemon, secret: agent.secret, actionId, states: ['cancelled'] }),
          ),
        ),
        sent: await sendingEach(surfaces, (stop) => stop(daemon, environment())),
        stored: storedStops(),
      }));
      const after = await withDaemon(stopsInForce);

      expect(first.sent).toEqual(eachStoringItsOwnStop(throughTheRoute, 'may be in force'));
      expect(scopesSince(first.before, second.before).toSorted()).toEqual(stoppedScopes());
      expect(second.cancelled).toMatchObject(
        first.waiting.map(({ actionId }) => ({ id: actionId, terminalCause: 'emergency_stop' })),
      );
      expect(second.sent).toEqual(eachStoringItsOwnStop(surfaces, 'recorded'));
      expect(scopesSince(second.before, after).toSorted()).toEqual(stoppedScopes());
      expect(storedStops()).toEqual(second.stored);
    },
    caseMilliseconds,
  );

  it(
    'prints a check that an agent can run with its own credential, and the check lists its stop only when one was recorded',
    async () => {
      const seen = await withDaemon(async (daemon) => {
        const agent = await newAgent(daemon, await loginHuman(daemon, installation.humanId));
        const unrecorded = await whileRecordsFail('ABORT', () =>
          invokeStop(daemon, environment(), agent),
        );
        const withoutIt = await scopesInThePrintedCheck(unrecorded, agent);
        const lost = await losingTheAnswerToAStop(daemon, (env) => invokeStop(daemon, env, agent));
        return {
          said: [unrecorded, lost].map(saidAtTerminal),
          withoutIt,
          withIt: await scopesInThePrintedCheck(lost, agent),
          scopeKey: `self:agent:${agent.principalId}`,
        };
      });

      expect(seen.said).toEqual(['nothing recorded', 'may be in force']);
      expect(seen.withoutIt).not.toContain(seen.scopeKey);
      expect(seen.withIt).toContain(seen.scopeKey);
    },
    caseMilliseconds,
  );
});
