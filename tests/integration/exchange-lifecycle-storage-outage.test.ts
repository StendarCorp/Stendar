import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { OperationIdSchema } from '@stendar/control/contracts/domain-envelopes';
import {
  agentPrincipalId,
  auditEventTypes,
  authenticateHuman,
  baseVenueConfiguration,
  cancelAsAgent,
  createStandingAuthorization,
  delayedResponseVenueConfiguration,
  exchangeAgentScopes,
  holdFor,
  invokeOperation,
  issueAgentCredential,
  launchVerificationDaemon,
  listAgentGrants,
  loginHuman,
  numberField,
  outputOf,
  pinnedClient,
  planBuy,
  proposeBuy,
  readVenueRecord,
  recordOf,
  recoverAsAgent,
  removeTemporaryLayouts,
  repositoryRoot,
  startVerificationDaemon,
  stopDaemon,
  temporaryLayout,
  textField,
  waitForAction,
  wideGrantDocument,
  type FaultCase,
  type VerificationDaemon,
} from './exchange-lifecycle-harness.ts';
import {
  openMcpStdioSession,
  type McpStdioSession,
} from '../../tooling/verify-stendar/src/mcp-stdio-client.ts';
import { inheritedProcessEnvironment } from '../../tooling/verify-stendar/src/process-environment.ts';
import { childRunning } from '@stendar/control/resources/process-signal';
import { matching } from '../matchers.js';

const testTimeoutMilliseconds = 180_000;
const venuePollMilliseconds = 100;
const venueWaitMilliseconds = 20_000;
const grantValidityMilliseconds = 3_600_000;
const credentialName = 'outage';
const privateDetail = '/private/fixture/product.sqlite fixture-private-detail';

type Fault =
  | { readonly kind: 'none' }
  | { readonly kind: 'storage-down' }
  | {
      readonly kind: 'table';
      readonly table: 'stendar_actions_records';
      readonly throws: 'storage' | 'defect';
    };

const moduleUrl = (file: string): string =>
  JSON.stringify(pathToFileURL(path.join(repositoryRoot, file)).href);

const faultingDaemonSource = [
  "import { createRequire } from 'node:module';",
  `const require = createRequire(${moduleUrl('apps/local-runtime/package.json')});`,
  "const Database = require('better-sqlite3-multiple-ciphers');",
  "let fault = { kind: 'none' };",
  "process.on('message', (next) => { fault = next; process.send({ applied: next.kind }); });",
  `const detail = ${JSON.stringify(privateDetail)};`,
  "const storageFailure = () => new Database.SqliteError(`disk I/O error ${detail}`, 'SQLITE_IOERR_READ');",
  'const { prepare, exec } = Database.prototype;',
  'Database.prototype.prepare = function (sql) {',
  "  if (fault.kind === 'table' && sql.includes(fault.table)) {",
  "    throw fault.throws === 'storage' ? storageFailure() : new TypeError(`fixture defect ${detail}`);",
  '  }',
  '  return prepare.call(this, sql);',
  '};',
  'Database.prototype.exec = function (sql) {',
  "  if (fault.kind === 'storage-down' && sql.startsWith('BEGIN')) throw storageFailure();",
  '  return exec.call(this, sql);',
  '};',
  `const { runVerificationEntry } = await import(${moduleUrl('tooling/verification-venue/dist/entrypoint.js')});`,
  'const controller = new AbortController();',
  "process.once('SIGTERM', () => controller.abort());",
  'process.exitCode = await runVerificationEntry({ signal: controller.signal });',
  'if (process.connected) process.disconnect();',
].join('\n');

const inject = (daemon: VerificationDaemon, fault: Fault): Promise<void> =>
  new Promise((resolve, reject) => {
    daemon.child.once('message', () => {
      resolve();
    });
    daemon.child.send(fault, (error) => {
      if (error !== null) reject(error);
    });
  });

const clientEnvironment = (daemon: VerificationDaemon): NodeJS.ProcessEnv => ({
  ...inheritedProcessEnvironment(),
  HOME: daemon.layout.root,
  STENDAR_LOCAL_RUNTIME_CONFIG_DIR: daemon.layout.configDirectory,
  STENDAR_LOCAL_RUNTIME_STATE_DIR: daemon.layout.stateDirectory,
});

const runCli = (
  { daemon, secret }: Pick<FaultCase, 'daemon' | 'secret'>,
  args: readonly string[],
) => {
  const ran = spawnSync(
    process.execPath,
    [path.join(repositoryRoot, 'interfaces/cli/dist/bin/stendar.js'), ...args, '--secret-fd', '0'],
    { env: clientEnvironment(daemon), input: secret, encoding: 'utf8' },
  );
  const answer = recordOf(JSON.parse(ran.stdout));
  return {
    status: ran.status,
    answer,
    result: recordOf(answer?.result),
    stderr: ran.stderr,
    printed: `${ran.stdout}${ran.stderr}`,
  };
};

const openMcp = ({ daemon, secret }: Pick<FaultCase, 'daemon' | 'secret'>) => {
  const credentials = path.join(daemon.layout.configDirectory, 'agent-credentials');
  mkdirSync(credentials, { recursive: true, mode: 0o700 });
  writeFileSync(path.join(credentials, `${credentialName}.credential`), secret, { mode: 0o600 });
  return openMcpStdioSession({
    command: process.execPath,
    args: [path.join(repositoryRoot, 'ai/mcp/dist/bin/stdio.js'), '--credential', credentialName],
    cwd: repositoryRoot,
    env: clientEnvironment(daemon),
    protocol: '2026-07-28',
    stderrPath: path.join(daemon.layout.root, 'mcp-stderr.log'),
    signal: AbortSignal.timeout(testTimeoutMilliseconds),
  });
};

const callMcp = async (mcp: McpStdioSession, name: string, input: Record<string, unknown>) => {
  const called = await mcp.callTool({ name, arguments: input });
  const structured = recordOf(called.structuredContent);
  if (structured === undefined) throw new Error(`${name} answered no structured content`);
  return { isError: called.isError, structured, text: called.text };
};

const submittedActions = async (daemon: VerificationDaemon) =>
  (await readVenueRecord(daemon)).requests
    .filter((request) => request.kind === 'submit')
    .map((request) => request.correlationId);

const waitForSubmitRequest = async (daemon: VerificationDaemon, actionId: string) => {
  const deadline = Date.now() + venueWaitMilliseconds;
  while (!(await submittedActions(daemon)).includes(actionId)) {
    if (Date.now() >= deadline) {
      throw new Error(`the venue never recorded a submit request for ${actionId}`);
    }
    await holdFor(venuePollMilliseconds);
  }
};

const storedExecutionScript = [
  "import Database from 'better-sqlite3';",
  'const [databasePath, actionId] = process.argv.slice(1);',
  'const database = new Database(databasePath);',
  'const rows = (sql) => database.prepare(sql).all(actionId);',
  'const attempts = "SELECT id FROM stendar_actions_attempts WHERE action_id = ?";',
  'const stored = {',
  "  states: rows('SELECT state FROM stendar_actions_records WHERE id = ?').map((row) => row.state),",
  '  attemptIds: rows(attempts).map((row) => row.id),',
  '  evidenceCount: rows(`SELECT attempt_id FROM stendar_actions_outcome_evidence WHERE attempt_id IN (${attempts})`).length,',
  '  reserved: rows("SELECT notional FROM stendar_authority_reservations WHERE action_id = ? AND status = \'active\'").map((row) => row.notional),',
  '};',
  'database.close();',
  'process.stdout.write(JSON.stringify(stored));',
].join('\n');

const storedExecution = (stateDirectory: string, actionId: string) => {
  const ran = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      storedExecutionScript,
      path.join(stateDirectory, 'product.sqlite'),
      actionId,
    ],
    { cwd: path.join(repositoryRoot, 'apps/local-runtime'), encoding: 'utf8' },
  );
  if (ran.status !== 0) throw new Error(`the stored execution was not readable\n${ran.stderr}`);
  return recordOf(JSON.parse(ran.stdout));
};

const credentialIdOf = (secret: string): string => {
  const [, credentialId] = /^stendar_credential_(.+)_[A-Za-z0-9_-]{43}$/u.exec(secret) ?? [];
  if (credentialId === undefined) throw new Error('the credential secret names no credential');
  return credentialId;
};

const revokeCredential = async ({ daemon, human: { humanId }, secret }: FaultCase) => {
  const human = await loginHuman(daemon, humanId);
  expect(
    outputOf(
      await invokeOperation(
        daemon,
        human.privateKey,
        human.session,
        'identity.credential.revoke',
        { credentialId: credentialIdOf(secret) },
        `revoke-${randomUUID()}`,
      ),
    ),
  ).toMatchObject({ kind: 'revoked' });
};

describe('an agent reaches the daemon while its local storage fails', () => {
  const startedDaemons: VerificationDaemon[] = [];
  const mcpSessions: McpStdioSession[] = [];

  afterEach(async () => {
    await Promise.all(mcpSessions.splice(0).map((mcp) => mcp.close()));
    await Promise.all(
      startedDaemons
        .splice(0)
        .filter((daemon) => childRunning(daemon.child))
        .map((daemon) => stopDaemon(daemon)),
    );
    removeTemporaryLayouts();
  }, testTimeoutMilliseconds);

  const start = async (
    venueConfiguration: VerificationDaemon['venueConfiguration'],
  ): Promise<FaultCase> => {
    const daemon = await launchVerificationDaemon({
      layout: temporaryLayout(),
      venueConfiguration,
      launch: {
        kind: 'built-bootstrap',
        bootstrap: { source: faultingDaemonSource, privateEnvironment: [] },
      },
      onLaunch: () => undefined,
    }).ready;
    startedDaemons.push(daemon);
    const human = await authenticateHuman(daemon, 'global');
    const secret = await issueAgentCredential({ daemon, human, scopes: exchangeAgentScopes });
    return { daemon, human, secret, principalId: await agentPrincipalId({ daemon, secret }) };
  };

  const authorizeTrades = ({ daemon, human, principalId }: FaultCase) =>
    createStandingAuthorization({
      daemon,
      human,
      document: wideGrantDocument({
        principalId,
        expiresAt: new Date(Date.now() + grantValidityMilliseconds).toISOString(),
      }),
    });

  const connectMcp = async (agent: FaultCase): Promise<McpStdioSession> => {
    const mcp = await openMcp(agent);
    mcpSessions.push(mcp);
    return mcp;
  };

  it(
    'a failed wait names the storage failure and the reread that keeps its cursor, the reread shows the later change, and a revoked credential cannot use it',
    async () => {
      const agent = await start(baseVenueConfiguration());
      const { daemon, secret } = agent;
      const mcp = await connectMcp(agent);
      const proposed = recordOf((await proposeBuy({ daemon, secret, quantity: '10' })).action);
      const actionId = textField(proposed, 'id');
      const version = numberField(proposed, 'version');
      const wait = {
        kind: 'action.read',
        arguments: { actionId },
        wait: {
          recordType: 'action',
          recordId: actionId,
          lastObservedVersion: version,
          durationMs: 1,
        },
      };
      const waitArguments = [
        'wait',
        `action:${actionId}`,
        '--after',
        String(version),
        '--for',
        '1ms',
      ];

      for (const fault of [
        { kind: 'table', table: 'stendar_actions_records', throws: 'storage' },
        { kind: 'storage-down' },
      ] as const) {
        await inject(daemon, fault);

        const cli = runCli(agent, waitArguments);
        expect({ status: cli.status, result: cli.result }).toEqual({
          status: 3,
          result: {
            kind: 'command-failed',
            code: 'STORAGE_UNAVAILABLE',
            message: matching.stringContaining('Read the record again'),
          },
        });
        expect(cli.stderr).toContain('Never send a change again to learn its outcome.');

        const waited = await callMcp(mcp, 'stendar_query', wait);
        expect(waited).toMatchObject({
          isError: true,
          structured: {
            outcome: 'rejected',
            error: { code: 'STORAGE_UNAVAILABLE', retryable: true },
            next: { kind: 'reread', tool: 'stendar_query', arguments: wait },
          },
        });
        expect(JSON.parse(waited.text)).toEqual(waited.structured);
        expect(waited.text).toContain('Never send a change again to learn its outcome.');

        for (const shown of [cli.printed, waited.text]) {
          expect(shown).not.toContain('fixture-private-detail');
          expect(shown).not.toContain(secret);
          expect(shown).not.toContain(daemon.stateDirectory);
        }
      }

      await expect(loginHuman(daemon, agent.human.humanId)).rejects.toMatchObject({
        code: 'STORAGE_UNAVAILABLE',
      });

      await inject(daemon, { kind: 'none' });
      await cancelAsAgent({ daemon, secret, actionId, idempotencyKey: `cancel-${randomUUID()}` });
      await waitForAction({ daemon, secret, actionId, states: ['cancelled'] });
      expect((await callMcp(mcp, 'stendar_query', wait)).structured).toMatchObject({
        outcome: 'succeeded',
        wait: { kind: 'record-changed', recordId: actionId },
        result: { action: { id: actionId, state: 'cancelled' } },
      });
      expect(runCli(agent, waitArguments)).toMatchObject({
        status: 0,
        result: { kind: 'record-changed' },
      });

      await revokeCredential(agent);
      const refused = await callMcp(mcp, 'stendar_query', wait);
      expect(refused.structured).toMatchObject({
        outcome: 'rejected',
        error: { code: 'AUTHENTICATION_REJECTED', retryable: false },
      });
      expect(refused.text).not.toContain('cancelled');
      const refusedCli = runCli(agent, waitArguments);
      expect(refusedCli).toMatchObject({ status: 3, result: { code: 'AUTHENTICATION_REJECTED' } });
      expect(refusedCli.printed).not.toContain('cancelled');
    },
    testTimeoutMilliseconds,
  );

  it(
    'a defect that is not a storage failure keeps its own malformed and disclosure answers',
    async () => {
      const agent = await start(baseVenueConfiguration());
      const { daemon, secret } = agent;
      const mcp = await connectMcp(agent);
      const actionId = textField(
        (await proposeBuy({ daemon, secret, quantity: '10' })).action,
        'id',
      );

      await inject(daemon, { kind: 'table', table: 'stendar_actions_records', throws: 'defect' });

      expect(
        runCli(agent, ['wait', `action:${actionId}`, '--after', '1', '--for', '1ms']),
      ).toMatchObject({ status: 3, result: { code: 'MALFORMED_RESPONSE' } });
      const read = await callMcp(mcp, 'stendar_query', {
        kind: 'action.read',
        arguments: { actionId },
      });
      expect(read.structured).toMatchObject({
        outcome: 'rejected',
        error: { code: 'DISCLOSURE_FAILED', retryable: false },
        next: null,
      });
      expect(read.text).not.toContain('fixture-private-detail');
    },
    testTimeoutMilliseconds,
  );

  it(
    'a proposal that storage cannot record submits nothing, and both callers are told to check it by key',
    async () => {
      const agent = await start(baseVenueConfiguration());
      const { daemon, secret } = agent;
      await authorizeTrades(agent);
      const mcp = await connectMcp(agent);
      const planned = await planBuy({ daemon, secret, quantity: '10' });
      const plan = {
        planId: textField(planned, 'planId'),
        planDigest: textField(planned, 'planDigest'),
      };
      const operationId = OperationIdSchema.parse('action.propose');
      const described = await pinnedClient(daemon, {
        kind: 'non-human-credential',
        secret,
      }).describe(operationId);
      if (described.kind !== 'operation-described') throw new Error('propose was not described');
      const { contract } = described;
      const keys = { mcp: `outage-mcp-${randomUUID()}`, cli: `outage-cli-${randomUUID()}` };

      await inject(daemon, { kind: 'table', table: 'stendar_actions_records', throws: 'storage' });
      const lost = await callMcp(mcp, 'stendar_plan_propose', {
        ...plan,
        idempotencyKey: keys.mcp,
      });
      const cli = runCli(agent, [
        'invoke',
        operationId,
        '--input',
        JSON.stringify({ ...plan, idempotencyKey: keys.cli, callerRequestId: 'outage-cli' }),
        '--contract-version',
        String(contract.contractVersion),
        '--input-digest',
        contract.inputDigest,
        '--output-digest',
        contract.outputDigest,
        '--contract-digest',
        contract.contractDigest,
        '--idempotency-key',
        keys.cli,
        '--request-id',
        'outage-cli',
      ]);
      await inject(daemon, { kind: 'none' });

      const check = { kind: operationId, recover: { idempotencyKey: keys.mcp } };
      expect(lost.structured).toMatchObject({
        outcome: 'lost',
        error: {
          code: 'response_lost',
          reason: 'STORAGE_UNAVAILABLE',
          idempotencyKey: keys.mcp,
        },
        next: { kind: 'check', tool: 'stendar_query', arguments: check },
      });
      expect(cli).toMatchObject({
        status: 6,
        result: { kind: 'outcome-unknown', code: 'STORAGE_UNAVAILABLE', idempotencyKey: keys.cli },
      });
      expect(cli.stderr).toContain(`operation-recover ${operationId} ${keys.cli}`);
      for (const shown of [cli.printed, lost.text]) {
        expect(shown).not.toContain('fixture-private-detail');
      }

      expect((await callMcp(mcp, 'stendar_query', check)).structured).toMatchObject({
        outcome: 'succeeded',
        result: { kind: 'not-found-yet' },
      });
      expect(
        await recoverAsAgent({ daemon, secret, operationId, idempotencyKey: keys.cli }),
      ).toMatchObject({ kind: 'record-unknown' });
      expect(await submittedActions(daemon)).toEqual([]);
      expect((await listAgentGrants(agent)).map((grant) => grant.reservations)).toEqual([[]]);
    },
    testTimeoutMilliseconds,
  );

  it(
    'an outage after a lost venue reply hides the order status without refusing it, and a restart settles the first attempt once',
    async () => {
      const agent = await start(delayedResponseVenueConfiguration());
      const { daemon, secret } = agent;
      await authorizeTrades(agent);
      const mcp = await connectMcp(agent);
      const actionId = textField(
        (await proposeBuy({ daemon, secret, quantity: '10', limitPrice: '1' })).action,
        'id',
      );
      await waitForSubmitRequest(daemon, actionId);

      await inject(daemon, { kind: 'storage-down' });
      const status = await callMcp(mcp, 'stendar_query', {
        kind: 'action.read',
        arguments: { actionId },
      });
      expect(status.structured).toMatchObject({
        outcome: 'rejected',
        error: { code: 'STORAGE_UNAVAILABLE' },
        next: { kind: 'reread' },
      });
      const exited = new Promise((resolve) => {
        daemon.child.once('exit', resolve);
      });
      daemon.child.kill('SIGKILL');
      await exited;
      const interrupted = storedExecution(daemon.stateDirectory, actionId);
      expect(interrupted).toEqual({
        states: ['executing'],
        attemptIds: [matching.any(String)],
        evidenceCount: 0,
        reserved: ['10.04'],
      });

      const restarted = await startVerificationDaemon({
        layout: daemon.layout,
        venueConfiguration: daemon.venueConfiguration,
        entry: 'built',
      });
      startedDaemons.push(restarted);
      const settled = await waitForAction({
        daemon: restarted,
        secret,
        actionId,
        states: ['succeeded'],
      });

      expect(settled).toMatchObject({ financialResult: { filledQuantity: '10' } });
      expect(await submittedActions(restarted)).toEqual([actionId]);
      expect((await readVenueRecord(restarted)).orders).toHaveLength(1);
      const human = await loginHuman(restarted, agent.human.humanId);
      expect(
        (await auditEventTypes({ daemon: restarted, human })).filter(
          (eventType) => eventType === 'action.outcome.recorded',
        ),
      ).toHaveLength(1);
      expect(
        (await listAgentGrants({ daemon: restarted, secret })).map((grant) => ({
          remaining: recordOf(recordOf(grant.remaining)?.notional)?.amount,
          reservations: grant.reservations,
        })),
      ).toEqual([{ remaining: '89.99', reservations: [] }]);
      await stopDaemon(restarted);
      expect(storedExecution(restarted.stateDirectory, actionId)).toMatchObject({
        states: ['succeeded'],
        attemptIds: interrupted?.attemptIds,
        reserved: [],
      });
    },
    testTimeoutMilliseconds,
  );
});
