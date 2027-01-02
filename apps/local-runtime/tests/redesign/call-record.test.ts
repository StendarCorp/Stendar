import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { Writable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ClientProtocolTransportUncertain } from '@stendar/client-protocol';
import { callRecordPath, previousCallRecordPath } from '@stendar/client-protocol/installation';
import {
  OperationIdSchema,
  OperationReferenceSchema,
} from '@stendar/control/contracts/domain-envelopes';
import type { ExchangeLifecycleInput } from '../../src/exchange-lifecycle/assembly.js';
import { coinbaseConnectorId, humanInvoke, plan, sellInput } from './coinbase-exchange-fixture.js';
import { agentClient, issueAgent, M3_AGENT_SCOPES } from './exchange-lifecycle-flow.js';
import {
  authedClient,
  authenticateHuman,
  cleanupCompositionHarness,
  invokeOperation,
  invokeSecret,
  recordOf,
  startInProcessDaemon,
  temporaryLayout,
  textField,
  type CompositionLayout,
  type InProcessDaemon,
} from './composition-harness.js';
import { matching } from '../../../../tests/matchers.js';
import { executeCuratedCommand } from '../../../../interfaces/cli/src/integration/curated.ts';
import { unusedClient } from '../../../../interfaces/cli/tests/checked-client.ts';
import type { CuratedConnection } from '../../../../interfaces/cli/src/integration/curated-support.ts';

afterEach(() => cleanupCompositionHarness());

const documentedCapBytes = 1_048_576;

const ordinary: ExchangeLifecycleInput = { lineagePosture: 'ordinary', executionBindings: [] };

const CallLineSchema = z.object({
  level: z.literal('info'),
  msg: z.literal('call'),
  context: z.record(z.string(), z.union([z.string(), z.number()])),
});

const fileText = (file: string): string => (existsSync(file) ? readFileSync(file, 'utf8') : '');

const recordedCalls = (daemon: InProcessDaemon) =>
  fileText(callRecordPath(daemon.stateDirectory))
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => CallLineSchema.parse(JSON.parse(line)).context);

const invocationsOf = (daemon: InProcessDaemon, operation: string) =>
  recordedCalls(daemon).filter(
    (call) => call.facility === 'invoke' && call.operation === operation,
  );

const warningsOf = (daemon: InProcessDaemon) =>
  daemon
    .logLines()
    .map((line) => recordOf(JSON.parse(line)))
    .filter((line) => line?.msg === 'the call record was not written')
    .map((line) => line?.context);

const traceOf = (result: unknown) => {
  const trace = recordOf(recordOf(result)?.trace);
  return { requestId: textField(trace, 'requestId'), traceId: textField(trace, 'traceId') };
};

const start = (layout: CompositionLayout = temporaryLayout()) =>
  startInProcessDaemon({ layout, ...ordinary });

const startWithAgent = async (scopes: readonly string[]) => {
  const daemon = await start();
  const human = await authenticateHuman(daemon, 'global');
  const agent = await issueAgent(daemon, human, 'caller', scopes);
  const self = await invokeSecret(daemon, agent.credentialSecret, 'identity.self.read', {});
  return {
    daemon,
    credentialSecret: agent.credentialSecret,
    principalId: textField(recordOf(recordOf(self)?.output)?.principal, 'principalId'),
  };
};

const humanGuess = async (
  daemon: InProcessDaemon,
  human: Awaited<ReturnType<typeof authenticateHuman>>,
  proofRequestId: string,
) => {
  const invocation = {
    operation: OperationReferenceSchema.parse({
      revision: 'operation-reference.v1',
      kind: 'operation-reference',
      operationId: 'authority.nonexistent.operation',
      contractVersion: 1,
      inputDigest: 'a'.repeat(64),
      outputDigest: 'b'.repeat(64),
      contractDigest: 'c'.repeat(64),
    }),
    input: {},
  };
  return authedClient(
    daemon,
    human.privateKey,
    human.session,
    Buffer.from(JSON.stringify(invocation)),
    proofRequestId,
  ).invoke(invocation);
};

const humanCli = (
  daemon: InProcessDaemon,
  human: Awaited<ReturnType<typeof authenticateHuman>>,
  requestPrefix: string,
  delivery: 'delivered' | 'lost-after-answer' = 'delivered',
): CuratedConnection => {
  let lastRequestId: string | undefined;
  let calls = 0;
  const unused = (): never => {
    throw new Error('stendar audit read asks for no challenge or session proof');
  };
  return {
    session: { humanId: human.humanId, ...human.session },
    lastRequestId: () => lastRequestId,
    client: unusedClient,
    capabilities: unused,
    beginFreshChallenge: unused,
    decisionSignature: unused,
    sessionProof: unused,
    reply: unused,
    invoke: async (operationId, input = {}) => {
      calls += 1;
      const requestId = `${requestPrefix}-${String(calls)}`;
      lastRequestId = requestId;
      const result = await invokeOperation(
        daemon,
        human.privateKey,
        human.session,
        operationId,
        input,
        requestId,
        { requestId },
      );
      if (delivery === 'lost-after-answer') {
        throw new ClientProtocolTransportUncertain({
          reason: 'reset',
          cause: Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }),
        });
      }
      const envelope = recordOf(result);
      return envelope !== undefined && 'output' in envelope ? envelope.output : result;
    },
  };
};

const cliAuditRead = async (connection: CuratedConnection, cursor?: string) => {
  const printed: string[] = [];
  const exitCode = await executeCuratedCommand(
    { kind: 'audit-read', limit: 7, cursor },
    {
      stdout: {
        write: (text: string) => {
          printed.push(text);
        },
      },
      stderr: new Writable({
        write(_chunk, _encoding, done) {
          done();
        },
      }),
      connect: () => connection,
      writeDescriptor: () => undefined,
    },
  );
  return {
    exitCode,
    printed: printed
      .join('')
      .split('\n')
      .filter((line) => line.length > 0)
      .map((line): unknown => JSON.parse(line)),
  };
};

describe('the daemon call record', () => {
  it('writes one line for an agent call that succeeds, naming the operation, the agent and outcome ok and holding nothing of its input', async () => {
    const { daemon, credentialSecret, principalId } = await startWithAgent(['audit:read']);

    const read = await invokeSecret(daemon, credentialSecret, 'audit.read', { limit: 7 });

    expect(recordOf(read)?.kind).toBe('normalized-result');
    await expect.poll(() => invocationsOf(daemon, 'audit.read')).toHaveLength(1);
    expect(invocationsOf(daemon, 'audit.read')).toEqual([
      {
        facility: 'invoke',
        operation: 'audit.read',
        principalKind: 'agent',
        principalId,
        outcome: 'ok',
        durationMs: matching.any(Number),
        ...traceOf(read),
      },
    ]);
  }, 180_000);

  it('writes one line with the refusal code and the agent for an agent call the daemon refuses', async () => {
    const { daemon, credentialSecret, principalId } = await startWithAgent(['audit:read']);

    const refused = await invokeSecret(daemon, credentialSecret, 'audit.verify', {});

    expect(recordOf(refused)?.code).toBe('MISSING_SCOPE');
    await expect.poll(() => invocationsOf(daemon, 'audit.verify')).toHaveLength(1);
    expect(invocationsOf(daemon, 'audit.verify')).toEqual([
      {
        facility: 'invoke',
        operation: 'audit.verify',
        principalKind: 'agent',
        principalId,
        outcome: 'MISSING_SCOPE',
        durationMs: matching.any(Number),
        ...traceOf(refused),
      },
    ]);
  }, 180_000);

  it('writes a result in which the operation refused under the code it gave, and an accepted result as accepted', async () => {
    const daemon = await start();
    const human = await authenticateHuman(daemon, 'global');
    const agent = await issueAgent(daemon, human, 'planner', M3_AGENT_SCOPES);
    const unknownBinding = `con_${'b'.repeat(32)}`;

    const blocked = await plan(daemon, agent.credentialSecret, {
      ...sellInput(unknownBinding),
      executionPosture: 'live_rail',
    });
    const refusedRequest = await humanInvoke(
      daemon,
      human,
      'connections.enrollment-request.create',
      { kind: 'new_connection', connectorId: coinbaseConnectorId, rail: 'verification_fixture' },
      'durable',
    );
    const acceptedRequest = await humanInvoke(
      daemon,
      human,
      'connections.enrollment-request.create',
      { kind: 'new_connection', connectorId: coinbaseConnectorId, rail: 'live_rail' },
      'durable',
    );

    expect(blocked).toMatchObject({
      kind: 'blocked',
      blocker: { code: 'EXECUTION_BINDING_UNKNOWN' },
    });
    expect(refusedRequest).toMatchObject({
      kind: 'rejected',
      reason: 'rail_not_allowed_in_lineage',
    });
    expect(acceptedRequest).toMatchObject({ kind: 'accepted' });
    await expect
      .poll(() => invocationsOf(daemon, 'connections.enrollment-request.create'))
      .toHaveLength(2);
    expect(invocationsOf(daemon, 'exchange.plan').map((call) => call.outcome)).toEqual([
      'EXECUTION_BINDING_UNKNOWN',
    ]);
    expect(
      invocationsOf(daemon, 'connections.enrollment-request.create').map((call) => call.outcome),
    ).toEqual(['rail_not_allowed_in_lineage', 'accepted']);
  }, 180_000);

  it('writes an audit read the operation refused under its declared code, apart from an accepted page', async () => {
    const { daemon, credentialSecret } = await startWithAgent(['audit:read']);

    const page = await invokeSecret(daemon, credentialSecret, 'audit.read', { limit: 7 });
    const refused = await invokeSecret(daemon, credentialSecret, 'audit.read', {
      limit: 7,
      cursor: 'not-a-cursor-this-daemon-sealed',
    });

    expect(recordOf(recordOf(page)?.output)?.accepted).toBe(true);
    expect(recordOf(refused)?.output).toEqual({ accepted: false, records: [], nextCursor: null });
    await expect.poll(() => invocationsOf(daemon, 'audit.read')).toHaveLength(2);
    expect(invocationsOf(daemon, 'audit.read').map((call) => call.outcome)).toEqual([
      'ok',
      'rejected',
    ]);
  }, 180_000);

  it('gives a permitted and a refused audit read the same meaning in the call record and in the CLI', async () => {
    const daemon = await start();
    const human = await authenticateHuman(daemon, 'global');
    const cli = humanCli(daemon, human, 'cli-audit-read');

    const permitted = await cliAuditRead(cli);
    const refused = await cliAuditRead(cli, 'not-a-cursor-this-daemon-sealed');

    expect(permitted).toEqual({
      exitCode: 0,
      printed: [matching.objectContaining({ accepted: true })],
    });
    expect(refused).toEqual({
      exitCode: 2,
      printed: [
        {
          requestId: 'cli-audit-read-2',
          result: { accepted: false, records: [], nextCursor: null },
        },
      ],
    });
    await expect.poll(() => invocationsOf(daemon, 'audit.read')).toHaveLength(2);
    expect(
      invocationsOf(daemon, 'audit.read').map((call) => [call.requestId, call.outcome]),
    ).toEqual([
      ['cli-audit-read-1', 'ok'],
      ['cli-audit-read-2', 'rejected'],
    ]);
  }, 180_000);

  it('keeps the audit read result in the call record when the CLI loses the answer, and the CLI reports a lost connection, not the page or a refusal', async () => {
    const daemon = await start();
    const human = await authenticateHuman(daemon, 'global');

    const permitted = await cliAuditRead(
      humanCli(daemon, human, 'lost-permitted', 'lost-after-answer'),
    );
    const refused = await cliAuditRead(
      humanCli(daemon, human, 'lost-refused', 'lost-after-answer'),
      'not-a-cursor-this-daemon-sealed',
    );

    expect([permitted, refused]).toEqual(
      ['lost-permitted-1', 'lost-refused-1'].map((requestId) => ({
        exitCode: 4,
        printed: [{ requestId, result: { kind: 'command-failed', code: 'ECONNRESET' } }],
      })),
    );
    await expect.poll(() => invocationsOf(daemon, 'audit.read')).toHaveLength(2);
    expect(
      invocationsOf(daemon, 'audit.read').map((call) => [
        call.outcome,
        call.clientReceived ?? 'delivered',
      ]),
    ).toEqual([
      ['ok', 'delivered'],
      ['rejected', 'delivered'],
    ]);
  }, 180_000);

  it('writes an emergency resume refused for a human without resume authority under its code', async () => {
    const daemon = await start();
    const human = await authenticateHuman(daemon, 'global');

    const resumed = await humanInvoke(
      daemon,
      human,
      'authority.emergency.resume',
      { scope: { kind: 'global' } },
      'durable',
    );

    expect(resumed).toEqual({ kind: 'forbidden' });
    await expect.poll(() => invocationsOf(daemon, 'authority.emergency.resume')).toHaveLength(1);
    expect(invocationsOf(daemon, 'authority.emergency.resume').map((call) => call.outcome)).toEqual(
      ['forbidden'],
    );
  }, 180_000);

  it('writes a query the operation answered as ok and a query it refused under the code it gave', async () => {
    const daemon = await start();
    const human = await authenticateHuman(daemon, 'global');
    const agent = await issueAgent(daemon, human, 'reader', M3_AGENT_SCOPES);
    const client = agentClient(daemon, agent.credentialSecret);
    const query = async (operationId: string, input: Readonly<Record<string, unknown>>) => {
      const queryKind = OperationIdSchema.parse(operationId);
      const described = await client.describe(queryKind);
      if (described.kind !== 'operation-described') throw new Error(`${operationId} not described`);
      return client.query({
        queryKind,
        contractVersion: described.contract.contractVersion,
        contractDigest: described.contract.contractDigest,
        arguments: input,
        requestId: `query-${operationId}`,
      });
    };

    const listed = await query('action.list', {});
    const unknown = await query('action.read', { actionId: `act_${'c'.repeat(32)}` });

    expect(listed).toMatchObject({ kind: 'normalized-result', output: { kind: 'listed' } });
    expect(unknown).toMatchObject({ kind: 'normalized-result', output: { kind: 'unknown' } });
    await expect
      .poll(() =>
        recordedCalls(daemon)
          .filter((call) => call.facility === 'query')
          .map((call) => [call.operation, call.outcome]),
      )
      .toEqual([
        ['action.list', 'ok'],
        ['action.read', 'unknown'],
      ]);
  }, 180_000);

  it('writes one line with OPERATION_UNAVAILABLE for a human session the listener refuses an unregistered operation', async () => {
    const daemon = await start();
    const human = await authenticateHuman(daemon);

    const refused = await humanGuess(daemon, human, 'human-guess');

    expect(recordOf(refused)?.code).toBe('OPERATION_UNAVAILABLE');
    await expect
      .poll(() => invocationsOf(daemon, 'authority.nonexistent.operation'))
      .toHaveLength(1);
    expect(invocationsOf(daemon, 'authority.nonexistent.operation')).toEqual([
      {
        facility: 'invoke',
        operation: 'authority.nonexistent.operation',
        principalKind: 'human',
        principalId: human.humanId,
        outcome: 'OPERATION_UNAVAILABLE',
        durationMs: matching.any(Number),
        ...traceOf(refused),
      },
    ]);
  }, 180_000);

  it('writes no part of a secret-shaped value that a call carries in its input', async () => {
    const daemon = await start();
    const human = await authenticateHuman(daemon);
    const carried = `stendar_credential_${randomBytes(16).toString('hex')}_${randomBytes(32).toString('base64url').slice(0, 43)}`;

    await invokeOperation(
      daemon,
      human.privateKey,
      human.session,
      'audit.read',
      { cursor: carried },
      'carried-secret',
    );

    await expect.poll(() => invocationsOf(daemon, 'audit.read')).toHaveLength(1);
    const written =
      fileText(callRecordPath(daemon.stateDirectory)) +
      fileText(previousCallRecordPath(daemon.stateDirectory));
    const slices = Array.from({ length: carried.length - 7 }, (_, start) =>
      carried.slice(start, start + 8),
    );
    expect(slices.filter((slice) => written.includes(slice))).toEqual([]);
  }, 180_000);

  it('moves a call record that a call would take past its cap to the previous file and starts a new one', async () => {
    const layout = temporaryLayout();
    const earlier = Buffer.from(`${'x'.repeat(documentedCapBytes - 6)}\n`);
    writeFileSync(callRecordPath(layout.stateDirectory), earlier, { mode: 0o600 });
    const daemon = await start(layout);
    const human = await authenticateHuman(daemon);

    await invokeOperation(
      daemon,
      human.privateKey,
      human.session,
      'identity.self.read',
      {},
      'self',
    );

    await expect.poll(() => invocationsOf(daemon, 'identity.self.read')).toHaveLength(1);
    expect(readFileSync(previousCallRecordPath(daemon.stateDirectory))).toEqual(earlier);
    expect(statSync(callRecordPath(daemon.stateDirectory)).size).toBeLessThanOrEqual(
      documentedCapBytes,
    );
    expect(
      recordedCalls(daemon).map((call) => [call.facility, call.operation, call.outcome]),
    ).toEqual([
      ['describe', 'identity.self.read', 'described'],
      ['invoke', 'identity.self.read', 'ok'],
    ]);
  }, 180_000);

  it('answers a call the same when its line cannot be written and logs one warning with the write failure code', async () => {
    const layout = temporaryLayout();
    mkdirSync(callRecordPath(layout.stateDirectory));
    const daemon = await start(layout);
    const human = await authenticateHuman(daemon);
    const selfRead = (requestId: string) =>
      invokeOperation(daemon, human.privateKey, human.session, 'identity.self.read', {}, requestId);

    const unwritten = await selfRead('self-unwritten');
    await selfRead('self-unwritten-again');
    rmSync(callRecordPath(layout.stateDirectory), { recursive: true });
    const written = await selfRead('self-written');

    await expect
      .poll(() => invocationsOf(daemon, 'identity.self.read').map((call) => call.traceId))
      .toContain(traceOf(written).traceId);
    expect(recordOf(unwritten)?.kind).toBe('normalized-result');
    expect(recordOf(unwritten)?.output).toEqual(recordOf(written)?.output);
    expect(warningsOf(daemon)).toEqual([{ code: 'EISDIR' }]);
  }, 180_000);
});
