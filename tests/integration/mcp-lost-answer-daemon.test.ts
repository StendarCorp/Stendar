import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openMcpStdioSession } from '../../tooling/verify-stendar/src/mcp-stdio-client.ts';
import { inheritedProcessEnvironment } from '../../tooling/verify-stendar/src/process-environment.ts';
import { matching } from '../matchers.js';
import {
  agentPrincipalId,
  authenticateHuman,
  baseVenueConfiguration,
  exchangeAgentScopes,
  issueAgentCredential,
  planBuy,
  readStateRecords,
  recordOf,
  removeTemporaryLayouts,
  repositoryRoot,
  startVerificationDaemon,
  stopDaemon,
  temporaryLayout,
  textField,
  type RunningDaemon,
} from './exchange-lifecycle-harness.ts';

const testTimeoutMilliseconds = 180_000;
const corruptingServer = fileURLToPath(
  new URL('fixtures/mcp-corrupting-replies.mts', import.meta.url),
);
const layout = temporaryLayout();
const corruptions = ['breaks the contract', 'answers another request', 'is lost'] as const;

interface Agent {
  readonly name: string;
  readonly secret: string;
  readonly principalId: string;
}

let daemon: RunningDaemon | undefined;
let asking: Agent;
let stopping: Agent;

const running = (): RunningDaemon => {
  if (daemon === undefined) throw new Error('the daemon did not start');
  return daemon;
};

const callTool = async (
  agent: Agent,
  args: readonly string[],
  call: { readonly name: string; readonly arguments: Readonly<Record<string, unknown>> },
) => {
  const session = await openMcpStdioSession({
    command: process.execPath,
    args,
    cwd: repositoryRoot,
    env: { ...inheritedProcessEnvironment(), ...layout.env },
    protocol: '2025-06-18',
    stderrPath: path.join(layout.root, `${agent.name}-${randomUUID()}.log`),
    signal: AbortSignal.timeout(testTimeoutMilliseconds),
  });
  try {
    return await session.callTool(call);
  } finally {
    await session.close();
  }
};

const honestServer = (agent: Agent) => [
  path.join(repositoryRoot, 'ai/mcp/dist/bin/stdio.js'),
  '--credential',
  agent.name,
];

const rowsOf = (table: string) => {
  const rows = readStateRecords(layout).tables[table];
  if (rows === undefined) throw new Error(`the daemon has no table ${table}`);
  return rows.map((row) => recordOf(row) ?? {});
};

const idsIn = (table: string) => rowsOf(table).map((row) => row.id);

const changes = [
  {
    tool: 'stendar_plan_propose',
    operation: 'action.propose',
    agent: () => asking,
    terms: async () => {
      const { planId, planDigest } = await planBuy({
        daemon: running(),
        secret: asking.secret,
        quantity: '1',
      });
      return { planId, planDigest };
    },
    records: 'stendar_actions_records',
    keys: { table: 'stendar_actions_idempotency_bindings', names: 'target_id' },
    found: (id: unknown) => ({ kind: 'record-recovered', recordId: id }),
    again: (id: unknown) => ({ replayed: true, action: { id } }),
  },
  {
    tool: 'stendar_control_request_create',
    operation: 'authority.control-change.create',
    agent: () => asking,
    terms: async () => ({
      proposal: {
        kind: 'issue_credential',
        principalKind: 'agent',
        displayName: `an agent ${randomUUID()}`,
        scopes: ['books:read'],
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      },
    }),
    records: 'stendar_authority_control_change_requests_v2',
    keys: { table: 'stendar_authority_control_change_bindings_v2', names: 'request_id' },
    found: (id: unknown) => ({ kind: 'record-recovered', recordId: id }),
    again: (id: unknown) => ({ kind: 'accepted', request: { id } }),
  },
  {
    tool: 'stendar_emergency_stop',
    operation: 'authority.emergency.stop',
    agent: () => stopping,
    terms: async () => ({
      scope: { kind: 'self', principalKind: 'agent', principalId: stopping.principalId },
    }),
    records: 'stendar_authority_emergency_restrictions',
    keys: { table: 'stendar_authority_emergency_restrictions', names: 'id' },
    found: (id: unknown) => ({
      restrictions: matching.arrayContaining([matching.objectContaining({ restrictionId: id })]),
    }),
    again: (id: unknown) => ({ replayed: true, restrictionId: id }),
  },
];

describe('integration: an MCP call that a real daemon committed before its answer went wrong', () => {
  beforeAll(async () => {
    const started = await startVerificationDaemon({
      layout,
      venueConfiguration: baseVenueConfiguration(),
    });
    daemon = started;
    const human = await authenticateHuman(started, 'global');
    const credentials = path.join(layout.configDirectory, 'agent-credentials');
    mkdirSync(credentials, { mode: 0o700 });
    const agentNamed = async (name: string): Promise<Agent> => {
      const secret = await issueAgentCredential({
        daemon: started,
        human,
        scopes: exchangeAgentScopes,
      });
      writeFileSync(path.join(credentials, `${name}.credential`), `${secret}\n`, { mode: 0o600 });
      return { name, secret, principalId: await agentPrincipalId({ daemon: started, secret }) };
    };
    asking = await agentNamed('asking-agent');
    stopping = await agentNamed('stopping-agent');
  }, testTimeoutMilliseconds);

  afterAll(async () => {
    if (daemon !== undefined) await stopDaemon(daemon);
    removeTemporaryLayouts();
  }, testTimeoutMilliseconds);

  it.each(
    changes.flatMap((change) => corruptions.map((corruption) => ({ ...change, corruption }))),
  )(
    '$tool reports it as lost when the answer $corruption, finds the one record it left, and a repeat adds none',
    async ({ tool, operation, agent, terms, records, keys, found, again, corruption }) => {
      const idempotencyKey = `lost-${randomUUID()}`;
      const call = { name: tool, arguments: { ...(await terms()), idempotencyKey } };
      const dispatchLog = path.join(layout.root, `${idempotencyKey}.dispatches`);
      const caller = agent();
      const earlier = idsIn(records);
      const made = () => ({
        records: idsIn(records).filter((id) => !earlier.includes(id)),
        underKey: rowsOf(keys.table)
          .filter((row) => row.idempotency_key === idempotencyKey)
          .map((row) => row[keys.names]),
      });

      const lost = await callTool(
        caller,
        [corruptingServer, caller.name, operation, corruption, dispatchLog],
        call,
      );

      const committed = made();
      expect(committed.records).toHaveLength(1);
      expect(committed.underKey).toEqual(committed.records);
      const dispatched = existsSync(dispatchLog)
        ? readFileSync(dispatchLog, 'utf8').trimEnd().split('\n')
        : [];
      expect(dispatched).toHaveLength(1);
      expect(lost.isError).toBe(true);
      expect(lost.structuredContent).toMatchObject({
        tool,
        operation,
        outcome: 'lost',
        error: { code: 'response_lost', requestId: dispatched[0], idempotencyKey },
        next: { kind: 'check', tool: 'stendar_query' },
      });

      const next = recordOf(recordOf(lost.structuredContent)?.next);
      const checked = await callTool(caller, honestServer(caller), {
        name: textField(next, 'tool'),
        arguments: recordOf(next?.arguments) ?? {},
      });
      expect(checked.structuredContent).toMatchObject({
        outcome: 'succeeded',
        result: found(committed.records[0]),
      });

      const repeated = await callTool(caller, honestServer(caller), call);
      expect(repeated.structuredContent).toMatchObject({
        outcome: 'succeeded',
        result: again(committed.records[0]),
      });
      expect(made()).toEqual(committed);
    },
    testTimeoutMilliseconds,
  );
});
