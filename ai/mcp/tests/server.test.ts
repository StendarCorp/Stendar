import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';

import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import {
  CLIENT_PROTOCOL_MAJOR,
  ClientProtocolError,
  ClientProtocolTransportNotSent,
  ClientProtocolTransportUncertain,
  OUTCOME_UNKNOWN_PROTOCOL_CODES,
  type ClientProtocolRequest,
  type ProtocolErrorCode,
} from '@stendar/client-protocol';
import {
  createClientProtocolClient,
  type ClientProtocolTransportResponse,
} from '@stendar/client-wire';
import { enrollmentRequestCreateContract } from '@stendar/connections';
import { actionCancelContract, actionProposeContract } from '@stendar/control/actions/operations';
import {
  emergencyListContract,
  emergencyStopContract,
  proposalCardAnswerContract,
} from '@stendar/control/authority/financial-operations';
import { controlChangeCreateContract } from '@stendar/control/authority/operations';
import {
  canonicalJsonSha256,
  POST_HANDLER_INVOCATION_REJECTION_CODES,
} from '@stendar/control/contracts';
import {
  makeOperationRegistry,
  publishedOperationReference,
} from '@stendar/control/contracts/assembly';
import { identitySelfReadContract } from '@stendar/control/identity/operations';
import { resolveInstallationLayout } from '@stendar/control/lifecycle';
import { lifecycleStatusContract } from '@stendar/control/lifecycle/operations';
import { runningBuild } from '@stendar/client-protocol/installation';
import { exchangePlanContract } from '@stendar/feature-exchange/assembly';
import { createOperationClient } from '@stendar/operation-client';
import { clientOperations } from '@stendar/operation-client/operations';
import { afterEach, assert, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { APP_CARD_HTML } from '../src/approval-card-app.js';
import { parseCredentialName, type CredentialName } from '../src/credential.js';
import {
  createMCPServer,
  type InstallationConnector,
  type MCPServerConfig,
} from '../src/server.js';
import { connectStdio } from '../src/transports/stdio.js';
import { HOW_TO_STOP, lineCodexShows } from './fixtures/shown-instructions.js';
import { matching } from '../../../tests/matchers.js';

const MODERN = { versionNegotiation: { mode: { pin: '2026-07-28' } } } as const;
const LEGACY = { supportedProtocolVersions: ['2025-06-18'] };
const CREDENTIAL = 'claude-code';
const SETUP = { kind: 'human-command', command: 'stendar mcp setup <client>' } as const;
const SECRET_GUIDANCE =
  'Run this yourself in a terminal. Never give the login passphrase, the unlock passphrase, or a key to an agent.';
const DAEMON_START = {
  kind: 'human-command',
  command: 'stendar daemon start',
  secretGuidance: SECRET_GUIDANCE,
} as const;
const DOCTOR = {
  kind: 'human-command',
  command: 'stendar doctor',
  secretGuidance: SECRET_GUIDANCE,
} as const;
const SETUP_OR_DAEMON_START = {
  kind: 'human-steps',
  commands: ['stendar setup', 'stendar daemon start'],
  guidance: 'Run `stendar setup` before enrollment, or `stendar daemon start` after it.',
  secretGuidance: SECRET_GUIDANCE,
} as const;
const NEVER_STARTED = {
  code: 'runtime_unreachable',
  runState: 'never_started',
  retryable: false,
} as const;
const CURRENT_BOOT = '3aefaee4-d987-42b5-9c93-5f2f9627b829';
const EARLIER_BOOT = '9b1c2d3e-4f50-4a6b-8c7d-0e1f2a3b4c5d';
const RECORDED_PID = 4321;
const RECORDED_START_TICKS = '100';
const LINUX_KERNEL = '6.8.0-45-generic';
const WSL_KERNEL = '5.15.153.1-microsoft-standard-WSL2';

const INSTRUCTIONS = [
  'To stop trading or everything, call stendar_emergency_stop for your own work (self). Say stopped only for the scope it answers stopped. To stop more, a user with emergency stop authority at global scope runs stendar emergency stop --scope global.',
  'Plan before proposing.',
  'Plans are inert.',
  'A proposal may execute at once.',
  'Only local-runtime approves, executes, and writes audit.',
  'A proposal that waits for a human may ask the human on an approval card in this app. Only the human answers the card, never the agent.',
  'stendar_query handles state, recovery, and waits.',
  'Follow the continuation timing.',
].join('\n');

const ACTION_ID = `act_${'2'.repeat(32)}`;
const digest = (character: string) => character.repeat(64);
const trace = {
  revision: 'trace-correlation.v1',
  kind: 'trace-correlation',
  traceId: 'trace_01',
  requestId: 'request_01',
} as const;
const ownReferences = new Map<string, ReturnType<typeof publishedOperationReference>>(
  clientOperations.map(({ contract }) => [
    contract.operationId,
    publishedOperationReference(contract),
  ]),
);
const THIS_BUILD = 'a';
const reference = (operationId: string, character: string) => ({
  revision: 'operation-reference.v1',
  kind: 'operation-reference',
  operationId,
  contractVersion: ownReferences.get(operationId)?.contractVersion ?? 1,
  inputDigest: digest(character),
  outputDigest: digest(character),
  contractDigest: digest(character),
  ...(character === THIS_BUILD ? ownReferences.get(operationId) : {}),
});
const neverRun = async (): Promise<never> => {
  throw new Error('the fake runtime runs no operation handler');
};
const registration = makeOperationRegistry(
  [
    identitySelfReadContract,
    lifecycleStatusContract,
    exchangePlanContract,
    actionProposeContract,
    controlChangeCreateContract,
    enrollmentRequestCreateContract,
    actionCancelContract,
    emergencyStopContract,
    emergencyListContract,
    proposalCardAnswerContract,
  ].map((contract) => ({ contract, handler: neverRun })),
);
const READ_ARTIFACT = {
  stateEffect: { kind: 'read' },
  lifecycle: { recovery: { kind: 'not-applicable' } },
} as const;
const principal = {
  revision: 'safe-principal-summary.v1',
  kind: 'safe-principal-summary',
  principalId: 'agent_01',
  principalKind: 'agent',
  displayName: 'Coding agent',
} as const;
const families = [
  { family: 'identity', status: 'active', restoringUnit: null },
  { family: 'agent-interfaces', status: 'active', restoringUnit: null },
] as const;
const ok = (body: unknown): ClientProtocolTransportResponse => ({ status: 200, body });
const normalized = (output: unknown) =>
  ok({ revision: 'normalized-invocation-result.v1', kind: 'normalized-result', output, trace });

const ALL_FACILITIES = ['describe', 'invoke', 'query', 'recover', 'wait', 'ceremony'] as const;

const scopedOperation = (operationId: string, overrides: Record<string, unknown> = {}) => ({
  operationId,
  availability: 'available',
  restoringUnit: null,
  blocker: null,
  ...overrides,
});

const capabilitiesBody = (
  catalogRevision: string,
  facilities: readonly string[] = ALL_FACILITIES,
  operationOverrides: Readonly<Record<string, Record<string, unknown> | 'hidden'>> = {},
) => ({
  kind: 'capabilities',
  selectedMajor: 1,
  runtimeInstanceId: 'runtime_01',
  catalogRevision,
  limits: { requestBytes: 65536, responseBytes: 1048576, maximumWaitMs: 1000 },
  facilities,
  ceremonyMethods: [],
  operations: [
    'identity.self.read',
    'lifecycle.status',
    'exchange.plan',
    'action.propose',
    'authority.control-change.create',
    'connections.enrollment-request.create',
    'action.cancel',
    'authority.emergency.stop',
    'identity.owner.association.offer.accept',
  ].flatMap((operationId) => {
    const override = operationOverrides[operationId];
    return override === 'hidden' ? [] : [scopedOperation(operationId, override)];
  }),
});

type Responder = (request: ClientProtocolRequest) => Promise<ClientProtocolTransportResponse>;

const readyDaemon =
  (state: {
    catalogRevision: string;
    character: string;
    facilities?: readonly string[];
    operations?: Readonly<Record<string, Record<string, unknown> | 'hidden'>>;
  }): Responder =>
  async (request) => {
    if (request.kind === 'capabilities') {
      return ok(capabilitiesBody(state.catalogRevision, state.facilities, state.operations));
    }
    if (request.kind === 'describe') {
      return ok({
        kind: 'operation-described',
        contract: reference(request.operationId, state.character),
        artifact: registration.describe(request.operationId)?.artifact ?? READ_ARTIFACT,
      });
    }
    if (request.kind === 'invoke') {
      if (request.invocation.operation.operationId === 'identity.self.read') {
        return normalized({
          kind: 'self',
          principal,
          recoveryCodeSet: null,
          recoveryCodeCount: null,
        });
      }
      return normalized({
        enrollment: 'initialized',
        clock: 'trusted',
        occupancyHeld: true,
        families,
      });
    }
    throw new Error(`unexpected request ${request.kind}`);
  };

const TracedSchema = z.looseObject({ trace: z.looseObject({ requestId: z.string() }) });

const requestIdOf = (request: ClientProtocolRequest): string | undefined => {
  if (request.kind === 'invoke') return request.invocation.requestId;
  return request.kind === 'query' ? request.query.requestId : undefined;
};

const answeredTo = (
  request: ClientProtocolRequest,
  response: ClientProtocolTransportResponse,
): ClientProtocolTransportResponse => {
  const requestId = requestIdOf(request);
  const traced = TracedSchema.safeParse(response.body);
  return requestId === undefined ||
    !traced.success ||
    traced.data.trace.requestId !== trace.requestId
    ? response
    : { ...response, body: { ...traced.data, trace: { ...traced.data.trace, requestId } } };
};

const clientOver =
  (
    respond: Responder,
    opened: (input: Parameters<InstallationConnector>[0]) => void = () => {},
  ): InstallationConnector =>
  (input) => {
    opened(input);
    const { descriptions } = input;
    return createOperationClient({
      ...(descriptions === undefined ? {} : { descriptions }),
      wireFor: () =>
        createClientProtocolClient({
          protocolMajor: CLIENT_PROTOCOL_MAJOR,
          transport: { request: async (request) => answeredTo(request, await respond(request)) },
        }),
    });
  };

const recordingDaemon = (respond: Responder) => {
  const credentials: unknown[] = [];
  const requests: ClientProtocolRequest[] = [];
  const connect = clientOver(
    async (request) => {
      requests.push(request);
      return respond(request);
    },
    ({ credentialFor }) => {
      credentials.push(credentialFor({ method: 'any', body: {}, requestId: 'any' }));
    },
  );
  return { connect, credentials, requests };
};

const roots: string[] = [];
const sessions: { close: () => Promise<void> }[] = [];

afterEach(async () => {
  for (const session of sessions.splice(0)) await session.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const agentSecret = () =>
  `stendar_credential_ncr_${randomBytes(16).toString('hex')}_${randomBytes(32).toString('base64url')}`;

const credentialName = (value: string): CredentialName => {
  const name = parseCredentialName(value);
  if (name === undefined) throw new Error(`invalid test credential name ${value}`);
  return name;
};

const installation = () => {
  const root = mkdtempSync(join(tmpdir(), 'stendar-mcp-server-'));
  roots.push(root);
  const config = join(root, 'config');
  mkdirSync(join(config, 'agent-credentials'), { recursive: true, mode: 0o700 });
  chmodSync(join(config, 'agent-credentials'), 0o700);
  const env = {
    HOME: root,
    STENDAR_LOCAL_RUNTIME_CONFIG_DIR: config,
    STENDAR_LOCAL_RUNTIME_STATE_DIR: join(root, 'state'),
  };
  const writeSecret = (secret: string, mode = 0o600) => {
    const path = join(config, 'agent-credentials', `${CREDENTIAL}.credential`);
    writeFileSync(path, `${secret}\n`, { mode });
    chmodSync(path, mode);
  };
  return { root, config, state: env.STENDAR_LOCAL_RUNTIME_STATE_DIR, env, writeSecret };
};

const hostFacts = (overrides: Partial<NonNullable<MCPServerConfig['host']>> = {}) => ({
  kernelRelease: () => LINUX_KERNEL,
  bootIdentity: () => ({ kind: 'known', id: CURRENT_BOOT }) as const,
  processStartTime: () => undefined,
  ...overrides,
});

const runRecordText = (input: { readonly boot?: string; readonly end: unknown }): string =>
  `${JSON.stringify({
    version: 'daemon-process.v1',
    boot: { kind: 'known', id: input.boot ?? CURRENT_BOOT },
    pid: RECORDED_PID,
    startTimeTicks: RECORDED_START_TICKS,
    startedAt: '2026-10-26T12:00:00.000Z',
    end: input.end,
  })}\n`;

const writeRunRecordText = (stateDirectory: string, text: string) => {
  mkdirSync(stateDirectory, { recursive: true, mode: 0o700 });
  writeFileSync(join(stateDirectory, 'daemon-process.json'), text, { mode: 0o600 });
};

const writeRunRecord = (
  stateDirectory: string,
  input: { readonly boot?: string; readonly end: unknown },
) => {
  writeRunRecordText(stateDirectory, runRecordText(input));
};

const connect = async (
  config: MCPServerConfig,
  clientOptions: typeof MODERN | typeof LEGACY = MODERN,
) => {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const handle = connectStdio(() => createMCPServer(config), serverTransport);
  const client = new Client({ name: 'server-test-client', version: '0.0.0' }, clientOptions);
  const unsolicited: string[] = [];
  client.fallbackNotificationHandler = async (notification) => {
    unsolicited.push(notification.method);
  };
  client.fallbackRequestHandler = async (request) => {
    unsolicited.push(request.method);
    return {};
  };
  await client.connect(clientTransport);
  sessions.push({
    close: async () => {
      await client.close();
      await handle.close();
    },
  });
  return { client, unsolicited };
};

const callCapabilities = (client: Client) =>
  client.callTool({ name: 'stendar_capabilities', arguments: {} });

const TextResultSchema = z.object({
  content: z.tuple([z.object({ type: z.literal('text'), text: z.string() })]),
});

const textOf = (result: unknown): string => TextResultSchema.parse(result).content[0].text;

interface SchemaNode {
  readonly type?: unknown;
  readonly const?: unknown;
  readonly enum?: readonly unknown[] | undefined;
  readonly required?: readonly string[] | undefined;
  readonly properties?: Readonly<Record<string, SchemaNode>> | undefined;
  readonly oneOf?: readonly SchemaNode[] | undefined;
  readonly anyOf?: readonly SchemaNode[] | undefined;
  readonly additionalProperties?: unknown;
  readonly minItems?: unknown;
  readonly maxItems?: unknown;
}

const SchemaNodeSchema: z.ZodType<SchemaNode> = z.lazy(() =>
  z.looseObject({
    additionalProperties: z.unknown().optional(),
    minItems: z.unknown().optional(),
    maxItems: z.unknown().optional(),
    type: z.unknown().optional(),
    const: z.unknown().optional(),
    enum: z.array(z.unknown()).optional(),
    required: z.array(z.string()).optional(),
    properties: z.record(z.string(), SchemaNodeSchema).optional(),
    oneOf: z.array(SchemaNodeSchema).optional(),
    anyOf: z.array(SchemaNodeSchema).optional(),
  }),
);

const nonNull = (node: SchemaNode | undefined): SchemaNode | undefined =>
  node?.anyOf?.find((variant) => variant.type !== 'null') ?? node;

const readyServer = (overrides: Partial<MCPServerConfig> = {}) => {
  const world = installation();
  const secret = agentSecret();
  world.writeSecret(secret);
  const state: Parameters<typeof readyDaemon>[0] = {
    catalogRevision: 'catalog_test_1',
    character: 'a',
  };
  const daemon = recordingDaemon(readyDaemon(state));
  const config: MCPServerConfig = {
    credentialName: credentialName(CREDENTIAL),
    platform: 'linux',
    env: world.env,
    connect: daemon.connect,
    host: hostFacts(),
    ...overrides,
  };
  return { world, secret, state, daemon, config };
};

const blocked = (error: Record<string, unknown>, next: Record<string, unknown>) => ({
  tool: 'stendar_capabilities',
  operation: 'capabilities',
  outcome: 'blocked',
  error,
  next,
});

const socketError = (code: string) => Object.assign(new Error(`socket ${code}`), { code });

const connectFailed = (code: string) =>
  new ClientProtocolTransportNotSent({ reason: 'connect', cause: socketError(code) });

const lostAfterWrite = (code = 'ECONNRESET') =>
  new ClientProtocolTransportUncertain({ reason: 'reset', cause: socketError(code) });

const refusingConnector = (code = 'ECONNREFUSED') =>
  recordingDaemon(async () => {
    throw connectFailed(code);
  }).connect;

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const DESTRUCTIVE_CLOSED_WORLD_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: true,
  openWorldHint: false,
};

describe('stendar MCP server tool list', () => {
  it.each([
    ['2026-07-28', MODERN],
    ['2025-06-18', LEGACY],
  ] as const)(
    'lists exactly nine tools the agent calls and one app-only tool, the card answer, with no resume or withdraw tool, each with every specified annotation hint and an object output schema on %s',
    async (_revision, clientOptions) => {
      const { client } = await connect(readyServer().config, clientOptions);

      const { tools } = await client.listTools();

      const appOnly = (tool: (typeof tools)[number]) =>
        z
          .object({ ui: z.object({ visibility: z.tuple([z.literal('app')]) }).loose() })
          .loose()
          .safeParse(tool._meta).success;
      const agentTools = tools.filter((tool) => !appOnly(tool));
      const appOnlyTools = tools.filter(appOnly);

      expect(agentTools.map((tool) => [tool.name, tool.annotations])).toEqual([
        ['stendar_capabilities', READ_ONLY_ANNOTATIONS],
        ['stendar_query', READ_ONLY_ANNOTATIONS],
        [
          'stendar_exchange_plan',
          {
            readOnlyHint: false,
            destructiveHint: false,
            idempotentHint: false,
            openWorldHint: true,
          },
        ],
        [
          'stendar_plan_propose',
          { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
        ],
        [
          'stendar_control_request_create',
          {
            readOnlyHint: false,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false,
          },
        ],
        [
          'stendar_connection_request_create',
          {
            readOnlyHint: false,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false,
          },
        ],
        ['stendar_action_cancel', DESTRUCTIVE_CLOSED_WORLD_ANNOTATIONS],
        ['stendar_emergency_stop', DESTRUCTIVE_CLOSED_WORLD_ANNOTATIONS],
        [
          'stendar_owner_association_accept',
          {
            readOnlyHint: false,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false,
          },
        ],
      ]);
      expect(appOnlyTools.map((tool) => [tool.name, tool.annotations])).toEqual([
        [
          'stendar_approval_card_answer',
          { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
        ],
      ]);
      for (const tool of tools) expect(tool.outputSchema?.type).toBe('object');
    },
  );

  it('says in each read tool description that it creates no state', async () => {
    const { client } = await connect(readyServer().config);

    const { tools } = await client.listTools();

    for (const name of ['stendar_capabilities', 'stendar_query']) {
      expect(tools.find((tool) => tool.name === name)?.description).toMatch(/creates no state/i);
    }
  });

  it("says in the stendar_query description to read the next page by passing the result's nextCursor back as arguments.cursor", async () => {
    const { client } = await connect(readyServer().config);

    const { tools } = await client.listTools();

    expect(tools.find((tool) => tool.name === 'stendar_query')?.description).toMatch(
      /next page.*stendar_query again.*nextCursor as arguments\.cursor/i,
    );
  });

  it("tells an agent asked for a pair's price to query exchange.quote.read for the venue's bid and ask, in both the stendar_query and stendar_exchange_plan descriptions", async () => {
    const { client } = await connect(readyServer().config);

    const { tools } = await client.listTools();

    for (const name of ['stendar_query', 'stendar_exchange_plan']) {
      expect(tools.find((tool) => tool.name === name)?.description).toMatch(
        /price.*exchange\.quote\.read.*bindingId.*accountId.*baseAsset and quoteAsset.*bid and ask/i,
      );
    }
  });

  it('says that a plan is inert and names stendar_plan_propose as the next tool', async () => {
    const { client } = await connect(readyServer().config);

    const { tools } = await client.listTools();

    const description = tools.find((tool) => tool.name === 'stendar_exchange_plan')?.description;
    expect(description).toMatch(/inert plan/i);
    expect(description).toContain('stendar_plan_propose');
  });

  it('says that a lost answer may still have stored a plan, which stays inert, and that only a planId it received can be proposed', async () => {
    const { client } = await connect(readyServer().config);

    const { tools } = await client.listTools();

    const description = tools.find((tool) => tool.name === 'stendar_exchange_plan')?.description;
    expect(description).toMatch(/outcome lost.*may have stored a plan/i);
    expect(description).toMatch(/propose only a planId .*received/i);
  });

  it('warns that a proposed plan may execute at once when policy or a standing authorization allows it, under the live trading controls', async () => {
    const { client } = await connect(readyServer().config);

    const { tools } = await client.listTools();

    const description = tools.find((tool) => tool.name === 'stendar_plan_propose')?.description;
    expect(description).toMatch(
      /may execute at once if policy allows it or a standing authorization covers it/i,
    );
    expect(description).toContain('Live trading controls still apply.');
  });

  it('takes the action.propose contract input without callerRequestId as the stendar_plan_propose input', async () => {
    const { client } = await connect(readyServer().config);

    const { tools } = await client.listTools();

    const input = SchemaNodeSchema.parse(
      tools.find((tool) => tool.name === 'stendar_plan_propose')?.inputSchema,
    );
    expect(Object.keys(input.properties ?? {}).sort()).toEqual([
      'explanation',
      'idempotencyKey',
      'planDigest',
      'planId',
    ]);
    expect(input.required?.slice().sort()).toEqual(['idempotencyKey', 'planDigest', 'planId']);
    expect(input.additionalProperties).toBe(false);
  });

  it('says that a control-change request is inert and grants nothing until a human accepts it', async () => {
    const { client } = await connect(readyServer().config);

    const { tools } = await client.listTools();

    const description = tools.find(
      (tool) => tool.name === 'stendar_control_request_create',
    )?.description;
    expect(description).toMatch(/inert control-change request/i);
    expect(description).toMatch(/grants nothing until a human accepts/i);
  });

  it('takes the authority.control-change.create contract input without callerRequestId, including a standing authorization proposal, as the stendar_control_request_create input', async () => {
    const { client } = await connect(readyServer().config);

    const { tools } = await client.listTools();

    const input = SchemaNodeSchema.parse(
      tools.find((tool) => tool.name === 'stendar_control_request_create')?.inputSchema,
    );
    expect(Object.keys(input.properties ?? {}).sort()).toEqual(['idempotencyKey', 'proposal']);
    expect(input.required?.slice().sort()).toEqual(['idempotencyKey', 'proposal']);
    expect(input.additionalProperties).toBe(false);
    const proposals = input.properties?.proposal?.oneOf ?? input.properties?.proposal?.anyOf ?? [];
    expect(proposals.map((variant) => variant.properties?.kind?.const)).toContain(
      'create_standing_authorization',
    );
  });

  it('says that a connection request is an inert enrollment request that holds no secret and grants nothing', async () => {
    const { client } = await connect(readyServer().config);

    const { tools } = await client.listTools();

    const description = tools.find(
      (tool) => tool.name === 'stendar_connection_request_create',
    )?.description;
    expect(description).toMatch(/inert enrollment request/i);
    expect(description).toMatch(/holds no secret and grants nothing/i);
  });

  it('says that the agent never asks for, receives, or relays the key of a connection it requests', async () => {
    const { client } = await connect(readyServer().config);

    const { tools } = await client.listTools();

    const description = tools.find(
      (tool) => tool.name === 'stendar_connection_request_create',
    )?.description;
    expect(description).toMatch(/never ask for, receive, or relay the key/i);
  });

  it('takes the connections.enrollment-request.create contract input without callerRequestId, for a new connection or a credential replacement, as the stendar_connection_request_create input', async () => {
    const { client } = await connect(readyServer().config);

    const { tools } = await client.listTools();

    const input = SchemaNodeSchema.parse(
      tools.find((tool) => tool.name === 'stendar_connection_request_create')?.inputSchema,
    );
    const variants = input.oneOf ?? input.anyOf ?? [];
    expect(variants.map((variant) => variant.properties?.kind?.const).sort()).toEqual([
      'credential_replacement',
      'new_connection',
    ]);
    for (const variant of variants) {
      const replacement = variant.properties?.kind?.const === 'credential_replacement';
      expect(Object.keys(variant.properties ?? {}).sort()).toEqual(
        [
          'connectorId',
          'idempotencyKey',
          'kind',
          'label',
          'rail',
          'validityMilliseconds',
          ...(replacement ? ['targetConnectionId'] : []),
        ].sort(),
      );
      expect(variant.required?.slice().sort()).toEqual(
        [
          'connectorId',
          'idempotencyKey',
          'kind',
          'rail',
          ...(replacement ? ['targetConnectionId'] : []),
        ].sort(),
      );
      expect(variant.additionalProperties).toBe(false);
    }
  });

  it('takes the action.cancel contract input without callerRequestId as the stendar_action_cancel input', async () => {
    const { client } = await connect(readyServer().config);

    const { tools } = await client.listTools();

    const input = SchemaNodeSchema.parse(
      tools.find((tool) => tool.name === 'stendar_action_cancel')?.inputSchema,
    );
    expect(Object.keys(input.properties ?? {}).sort()).toEqual(['actionId', 'idempotencyKey']);
    expect(input.required?.slice().sort()).toEqual(['actionId', 'idempotencyKey']);
    expect(input.additionalProperties).toBe(false);
  });

  it('takes the authority.emergency.stop contract input without callerRequestId, with the self, workspace, connector, and global scopes, as the stendar_emergency_stop input', async () => {
    const { client } = await connect(readyServer().config);

    const { tools } = await client.listTools();

    const input = SchemaNodeSchema.parse(
      tools.find((tool) => tool.name === 'stendar_emergency_stop')?.inputSchema,
    );
    expect(Object.keys(input.properties ?? {}).sort()).toEqual(['idempotencyKey', 'scope']);
    expect(input.required?.slice().sort()).toEqual(['idempotencyKey', 'scope']);
    expect(input.additionalProperties).toBe(false);
    const scopes = input.properties?.scope?.oneOf ?? input.properties?.scope?.anyOf ?? [];
    expect(scopes.map((variant) => variant.properties?.kind?.const).sort()).toEqual([
      'connector',
      'global',
      'self',
      'workspace',
    ]);
  });

  it('says that cancellation is requested for an action, including one that waits for approval', async () => {
    const { client } = await connect(readyServer().config);

    const { tools } = await client.listTools();

    const description = tools.find((tool) => tool.name === 'stendar_action_cancel')?.description;
    expect(description).toMatch(/request cancellation/i);
    expect(description).toMatch(/waits for approval/i);
  });

  it('says that an emergency stop can cover the self scope that stendar_capabilities reports', async () => {
    const { client } = await connect(readyServer().config);

    const { tools } = await client.listTools();

    const description = tools.find((tool) => tool.name === 'stendar_emergency_stop')?.description;
    expect(description).toMatch(/self scope/i);
    expect(description).toContain('stendar_capabilities');
  });

  it('says that only a human lifts an emergency stop', async () => {
    const { client } = await connect(readyServer().config);

    const { tools } = await client.listTools();

    const description = tools.find((tool) => tool.name === 'stendar_emergency_stop')?.description;
    expect(description).toMatch(/only a human lifts/i);
  });

  it('takes the exchange.plan contract input, a limit or a market order sized by quantity or quote notional with a required execution posture, as the stendar_exchange_plan input', async () => {
    const { client } = await connect(readyServer().config);

    const { tools } = await client.listTools();

    const input = SchemaNodeSchema.parse(
      tools.find((tool) => tool.name === 'stendar_exchange_plan')?.inputSchema,
    );
    const variants = input.oneOf ?? input.anyOf ?? [];
    const shapes = variants.map((variant) => ({
      orderType: variant.properties?.orderType?.const,
      sizing: variant.required?.includes('quoteNotional') ? 'quoteNotional' : 'quantity',
      posture: variant.required?.includes('executionPosture') ? 'required' : 'absent',
    }));
    expect(shapes).toEqual(
      matching.arrayContaining([
        { orderType: 'limit', sizing: 'quantity', posture: 'required' },
        { orderType: 'market', sizing: 'quantity', posture: 'required' },
        { orderType: 'limit', sizing: 'quoteNotional', posture: 'required' },
        { orderType: 'market', sizing: 'quoteNotional', posture: 'required' },
      ]),
    );
    expect(shapes).toHaveLength(4);
    for (const variant of variants) {
      expect(variant.required).toEqual(
        matching.arrayContaining(['accountId', 'bindingId', 'side', 'orderType']),
      );
      expect(variant.properties?.callerRequestId).toBeUndefined();
      expect(variant.additionalProperties).toBe(false);
    }
  });

  it('names the common query kinds in the stendar_query description', async () => {
    const { client } = await connect(readyServer().config);

    const { tools } = await client.listTools();

    const description = tools.find((tool) => tool.name === 'stendar_query')?.description ?? '';
    for (const kind of [
      'action.read',
      'action.list',
      'authority.control-change.read',
      'connections.enrollment-request.read',
      'authority.standing-authorization.list',
      'authority.policy.read',
      'authority.emergency.list',
      'books.orders.list',
      'books.fills.list',
      'audit.read',
      'audit.verify',
      'doctor.read',
    ]) {
      expect(description).toContain(kind);
    }
  });

  it('types the stendar_query envelope, wait outcome, and continuation and leaves the result as an open object', async () => {
    const { client } = await connect(readyServer().config);

    const { tools } = await client.listTools();

    const outputSchema = SchemaNodeSchema.parse(
      tools.find((tool) => tool.name === 'stendar_query')?.outputSchema,
    );
    const succeeded = outputSchema.oneOf?.find(
      (variant) => variant.properties?.outcome?.const === 'succeeded',
    );
    expect(Object.keys(succeeded?.properties ?? {}).sort()).toEqual([
      'continuation',
      'next',
      'operation',
      'outcome',
      'result',
      'tool',
      'wait',
    ]);
    expect(succeeded?.properties?.tool?.const).toBe('stendar_query');
    expect(succeeded?.properties?.result?.type).toBe('object');
    expect(succeeded?.properties?.result?.properties).toBeUndefined();
    const wait = nonNull(succeeded?.properties?.wait);
    expect(wait?.properties?.kind?.enum).toEqual(['record-changed', 'record-unchanged']);
    expect(wait?.required?.slice().sort()).toEqual(['kind', 'recordId', 'recordType', 'version']);
    const continuation = nonNull(succeeded?.properties?.continuation);
    expect(continuation?.required?.slice().sort()).toEqual([
      'maximumWaitMs',
      'notBefore',
      'suggestedWaitMs',
      'wait',
    ]);
    expect(continuation?.properties?.wait?.required?.slice().sort()).toEqual([
      'durationMs',
      'lastObservedVersion',
      'recordId',
      'recordType',
    ]);
  });

  it('carries a private one-hour cache hint on 2026-07-28 tools/list and server/discover', async () => {
    const { client } = await connect(readyServer().config, MODERN);

    const listed: Record<string, unknown> = await client.listTools();
    const discovered: Record<string, unknown> = await client.discover();

    expect([listed.ttlMs, listed.cacheScope]).toEqual([3_600_000, 'private']);
    expect([discovered.ttlMs, discovered.cacheScope]).toEqual([3_600_000, 'private']);
  });

  it.each([
    ['2026-07-28', MODERN],
    ['2025-06-18', LEGACY],
  ] as const)(
    'states exactly the cross-tool rules as server instructions on %s',
    async (_revision, clientOptions) => {
      const { client } = await connect(readyServer().config, clientOptions);

      expect(client.getInstructions()).toBe(INSTRUCTIONS);
    },
  );

  it.each([
    ['2026-07-28', MODERN],
    ['2025-06-18', LEGACY],
  ] as const)(
    'tells a model that Codex shows only the first line how to stop, when to say stopped, and who stops more, on %s',
    async (_revision, clientOptions) => {
      const { client } = await connect(readyServer().config, clientOptions);

      expect(lineCodexShows(client.getInstructions())).toMatch(HOW_TO_STOP);
    },
  );

  it('offers no prompts or tasks, lists only the approval card resource, and sends no request or notification of its own during a call', async () => {
    const { client, unsolicited } = await connect(readyServer().config, MODERN);

    await callCapabilities(client);

    const capabilities = client.getServerCapabilities();
    expect(capabilities?.prompts).toBeUndefined();
    expect(capabilities?.resources).toEqual({ listChanged: false });
    expect((await client.listResources()).resources.map((resource) => resource.uri)).toEqual([
      'ui://stendar/approval-card',
    ]);
    expect(capabilities?.tasks).toBeUndefined();
    expect(capabilities?.tools?.listChanged).toBe(false);
    expect(unsolicited).toEqual([]);
  });
});

describe('stendar_capabilities', () => {
  it.each([
    ['2026-07-28', MODERN],
    ['2025-06-18', LEGACY],
  ] as const)(
    'returns the protocol facts, the agent principal, each tool entry, and the family statuses on %s',
    async (_revision, clientOptions) => {
      const { client } = await connect(readyServer().config, clientOptions);

      const result = await callCapabilities(client);

      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toEqual({
        tool: 'stendar_capabilities',
        operation: 'capabilities',
        outcome: 'succeeded',
        result: {
          protocol: { major: 1, catalogRevision: 'catalog_test_1', maximumWaitMs: 1000 },
          principal,
          tools: [
            {
              tool: 'stendar_capabilities',
              operation: 'capabilities',
              availability: 'available',
              restoringUnit: null,
              blocker: null,
            },
            {
              tool: 'stendar_query',
              operation: 'query',
              availability: 'available',
              restoringUnit: null,
              blocker: null,
            },
            {
              tool: 'stendar_exchange_plan',
              operation: 'exchange.plan',
              availability: 'available',
              restoringUnit: null,
              blocker: null,
            },
            {
              tool: 'stendar_plan_propose',
              operation: 'action.propose',
              availability: 'available',
              restoringUnit: null,
              blocker: null,
            },
            {
              tool: 'stendar_control_request_create',
              operation: 'authority.control-change.create',
              availability: 'available',
              restoringUnit: null,
              blocker: null,
            },
            {
              tool: 'stendar_connection_request_create',
              operation: 'connections.enrollment-request.create',
              availability: 'available',
              restoringUnit: null,
              blocker: null,
            },
            {
              tool: 'stendar_action_cancel',
              operation: 'action.cancel',
              availability: 'available',
              restoringUnit: null,
              blocker: null,
            },
            {
              tool: 'stendar_emergency_stop',
              operation: 'authority.emergency.stop',
              availability: 'available',
              restoringUnit: null,
              blocker: null,
            },
            {
              tool: 'stendar_owner_association_accept',
              operation: 'identity.owner.association.offer.accept',
              availability: 'available',
              restoringUnit: null,
              blocker: null,
            },
          ],
          families,
        },
        next: null,
      });
      const text = textOf(result);
      expect(JSON.parse(text)).toEqual(result.structuredContent);
      expect(text).toBe(JSON.stringify(JSON.parse(text)));
    },
  );

  it.each([
    [
      'without the wait facility',
      'limited',
      ['describe', 'invoke', 'query', 'recover', 'ceremony'],
    ],
    [
      'without the query facility',
      'unavailable',
      ['describe', 'invoke', 'recover', 'wait', 'ceremony'],
    ],
    [
      'without the describe facility',
      'unavailable',
      ['invoke', 'query', 'recover', 'wait', 'ceremony'],
    ],
  ] as const)(
    'reports stendar_query from a runtime %s as %s with no blocker or restoring unit',
    async (_case, availability, facilities) => {
      const ready = readyServer();
      ready.state.facilities = facilities;
      const { client } = await connect(ready.config);

      const result = await callCapabilities(client);

      expect(result.structuredContent).toMatchObject({
        outcome: 'succeeded',
        result: {
          tools: [
            { tool: 'stendar_capabilities', availability: 'available' },
            {
              tool: 'stendar_query',
              operation: 'query',
              availability,
              restoringUnit: null,
              blocker: null,
            },
            { tool: 'stendar_exchange_plan' },
            { tool: 'stendar_plan_propose' },
            { tool: 'stendar_control_request_create' },
            { tool: 'stendar_connection_request_create' },
            { tool: 'stendar_action_cancel' },
            { tool: 'stendar_emergency_stop' },
            { tool: 'stendar_owner_association_accept' },
          ],
        },
      });
    },
  );

  it('authenticates every call with the secret the credential file holds at that moment', async () => {
    const ready = readyServer();
    const { client } = await connect(ready.config);
    await callCapabilities(client);
    const replacement = agentSecret();
    ready.world.writeSecret(replacement);

    await callCapabilities(client);

    expect(ready.daemon.credentials).toEqual([
      { kind: 'non-human-credential', secret: ready.secret },
      { kind: 'non-human-credential', secret: replacement },
    ]);
  });

  it('invokes each read with the exact contract the runtime described', async () => {
    const ready = readyServer();
    const { client } = await connect(ready.config);

    await callCapabilities(client);

    const invocations = ready.daemon.requests.flatMap((request) =>
      request.kind === 'invoke' ? [request.invocation] : [],
    );
    expect(invocations.map((invocation) => invocation.operation)).toEqual(
      matching.arrayContaining([
        reference('identity.self.read', 'a'),
        reference('lifecycle.status', 'a'),
      ]),
    );
    expect(invocations).toHaveLength(2);
    expect(invocations.every((invocation) => JSON.stringify(invocation.input) === '{}')).toBe(true);
  });

  it('keeps the newer catalog revision contracts when an overlapping call from the older revision finishes last', async () => {
    const ready = readyServer();
    const fresh = readyDaemon(ready.state);
    const olderReleased = Promise.withResolvers<void>();
    const olderHeld = Promise.withResolvers<void>();
    let holding = true;
    const daemon = recordingDaemon(async (request) => {
      const response = await fresh(request);
      if (holding && request.kind === 'describe' && request.operationId === 'lifecycle.status') {
        holding = false;
        olderHeld.resolve();
        await olderReleased.promise;
      }
      return response;
    });
    const { client } = await connect({ ...ready.config, connect: daemon.connect });
    const older = callCapabilities(client);
    await olderHeld.promise;
    ready.state.catalogRevision = 'catalog_test_2';
    ready.state.character = 'b';
    await callCapabilities(client);
    olderReleased.resolve();
    await older;
    const before = daemon.requests.length;

    const result = await callCapabilities(client);

    expect(result.isError).not.toBe(true);
    expect(
      daemon.requests
        .slice(before)
        .flatMap((request) => (request.kind === 'invoke' ? [request.invocation.operation] : [])),
    ).toEqual([reference('identity.self.read', 'b'), reference('lifecycle.status', 'b')]);
  });

  it.each([
    ['2026-07-28', MODERN],
    ['2025-06-18', LEGACY],
  ] as const)(
    'aborts the runtime request when the client cancels the call on %s',
    async (_revision, clientOptions) => {
      const ready = readyServer();
      const signals: (AbortSignal | undefined)[] = [];
      const requested = Promise.withResolvers<void>();
      const unanswered = clientOver(
        () => {
          requested.resolve();
          return new Promise<never>(() => {});
        },
        ({ signal }) => {
          signals.push(signal);
        },
      );
      const { client } = await connect({ ...ready.config, connect: unanswered }, clientOptions);
      await client.listTools();
      const cancel = new AbortController();
      const call = client.callTool(
        { name: 'stendar_capabilities', arguments: {} },
        { signal: cancel.signal },
      );
      await requested.promise;

      cancel.abort();

      await expect(call).rejects.toThrow(/aborted/);
      await expect.poll(() => signals[0]?.aborted).toBe(true);
    },
  );

  it('returns a stale-digest rejection with a refresh step and describes the operation again on the next call', async () => {
    const ready = readyServer();
    let stale = true;
    const fresh = readyDaemon(ready.state);
    const daemon = recordingDaemon(async (request) => {
      if (
        stale &&
        request.kind === 'invoke' &&
        request.invocation.operation.operationId === 'identity.self.read'
      ) {
        stale = false;
        return ok({
          revision: 'invocation-rejected.v1',
          kind: 'invocation-rejected',
          code: 'OPERATION_DIGEST_STALE',
          retryable: false,
          fieldIssues: [],
          currentContract: reference('identity.self.read', 'c'),
          nextActions: [
            {
              revision: 'safe-next-action.v1',
              kind: 'refresh-contract',
              operation: reference('identity.self.read', 'c'),
            },
          ],
          trace,
        });
      }
      return fresh(request);
    });
    const { client } = await connect({ ...ready.config, connect: daemon.connect });

    const rejected = await callCapabilities(client);
    const retried = await callCapabilities(client);

    expect(rejected.isError).toBe(true);
    expect(rejected.structuredContent).toEqual({
      tool: 'stendar_capabilities',
      operation: 'capabilities',
      outcome: 'rejected',
      error: { code: 'OPERATION_DIGEST_STALE', retryable: false, fieldIssues: [] },
      next: { kind: 'refresh-contract', tool: 'stendar_capabilities' },
    });
    expect(JSON.parse(textOf(rejected))).toEqual(rejected.structuredContent);
    expect(retried.isError).not.toBe(true);
    expect(
      daemon.requests.filter(
        (request) => request.kind === 'describe' && request.operationId === 'identity.self.read',
      ),
    ).toHaveLength(2);
  });

  it('reports an operation the runtime will not describe as a rejected call with a stable code', async () => {
    const ready = readyServer();
    const fresh = readyDaemon(ready.state);
    const daemon = recordingDaemon(async (request) =>
      request.kind === 'describe' && request.operationId === 'identity.self.read'
        ? ok({ kind: 'operation-unavailable' })
        : fresh(request),
    );
    const { client } = await connect({ ...ready.config, connect: daemon.connect });

    const result = await callCapabilities(client);

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({
      tool: 'stendar_capabilities',
      operation: 'capabilities',
      outcome: 'rejected',
      error: { code: 'OPERATION_UNAVAILABLE', retryable: false, fieldIssues: [] },
      next: null,
    });
  });

  it('reports a disclosure failure as a rejected call with its stable code', async () => {
    const ready = readyServer();
    const fresh = readyDaemon(ready.state);
    const daemon = recordingDaemon(async (request) =>
      request.kind === 'invoke'
        ? ok({
            revision: 'disclosure-failure.v1',
            kind: 'disclosure-failure',
            code: 'DISCLOSURE_FAILED',
            diagnosticReference: 'diagnostic_01',
            trace,
          })
        : fresh(request),
    );
    const { client } = await connect({ ...ready.config, connect: daemon.connect });

    const result = await callCapabilities(client);

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({
      tool: 'stendar_capabilities',
      operation: 'capabilities',
      outcome: 'rejected',
      error: { code: 'DISCLOSURE_FAILED', retryable: false, fieldIssues: [] },
      next: null,
    });
  });
});

const callQuery = (client: Client, input: Record<string, unknown>) =>
  client.callTool({ name: 'stendar_query', arguments: input });

const PLAN_ID = `pln_${'1'.repeat(32)}`;
const PLAN_DIGEST = digest('d');

const actionDto = (overrides: Record<string, unknown> = {}) => ({
  id: ACTION_ID,
  version: 1,
  planId: PLAN_ID,
  planDigest: PLAN_DIGEST,
  state: 'scheduled',
  terminalCause: null,
  pendingReason: null,
  coverage: { kind: 'policy_allow', standingAuthorizationId: null },
  approvalValidity: { kind: 'none' },
  financialResult: null,
  objectiveMet: null,
  blocker: null,
  attempts: [],
  ...overrides,
});

const heldAction = (overrides: Record<string, unknown> = {}) =>
  actionDto({
    state: 'awaiting_approval',
    coverage: { kind: 'human_approval', standingAuthorizationId: null },
    blocker: {
      code: 'EMERGENCY_STOP',
      message: 'an emergency stop at global holds this action, so it will not start',
      details: { restrictionId: `emr_${'4'.repeat(32)}`, scopeKey: 'global' },
    },
    ...overrides,
  });

const FILL_FACTS = {
  actionId: ACTION_ID,
  executionPosture: 'verification_fixture',
  provenance: {
    bindingId: 'binding_1',
    sourceSequence: 7,
    observedAt: '2026-10-07T16:44:30.000Z',
  },
  recordedAt: '2026-10-07T16:44:30.000Z',
} as const;

const fillItem = (character: string) => ({
  id: `fil_${character.repeat(32)}`,
  orderId: `ord_${character.repeat(32)}`,
  quantity: '1',
  price: '1.03',
  ...FILL_FACTS,
});

const FILLS = {
  kind: 'listed',
  items: [fillItem('1')],
  nextCursor: null,
};

const queryDaemon = (
  state: Parameters<typeof readyDaemon>[0],
  answer: (request: ClientProtocolRequest) => ClientProtocolTransportResponse | undefined = (
    request,
  ) => (request.kind === 'query' ? normalized(FILLS) : undefined),
) => {
  const fresh = readyDaemon(state);
  return recordingDaemon(async (request) => answer(request) ?? fresh(request));
};

const queryServer = (answer?: Parameters<typeof queryDaemon>[1]) => {
  const ready = readyServer();
  const daemon = queryDaemon(ready.state, answer);
  return { ...ready, daemon, config: { ...ready.config, connect: daemon.connect } };
};

const queriesOf = (requests: readonly ClientProtocolRequest[]) =>
  requests.flatMap((request) => (request.kind === 'query' ? [request.query] : []));

describe('stendar_query', () => {
  it('runs any read kind with its arguments under the exact contract the runtime described and returns the result in the envelope', async () => {
    const ready = queryServer();
    const { client } = await connect(ready.config);

    const result = await callQuery(client, { kind: 'books.fills.list', arguments: { limit: 5 } });

    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toEqual({
      tool: 'stendar_query',
      operation: 'books.fills.list',
      outcome: 'succeeded',
      result: FILLS,
      wait: null,
      continuation: null,
      next: null,
    });
    expect(queriesOf(ready.daemon.requests)).toEqual([
      {
        queryKind: 'books.fills.list',
        contractVersion: reference('books.fills.list', THIS_BUILD).contractVersion,
        contractDigest: reference('books.fills.list', THIS_BUILD).contractDigest,
        arguments: { limit: 5 },
        requestId: matching.stringMatching(/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,255}$/u),
      },
    ]);
  });

  it('sends an empty arguments object when the agent gives none', async () => {
    const ready = queryServer();
    const { client } = await connect(ready.config);

    await callQuery(client, { kind: 'identity.self.read' });

    expect(queriesOf(ready.daemon.requests).map((query) => query.arguments)).toEqual([{}]);
  });

  it("pages through a list when the agent passes the result's nextCursor back as arguments.cursor, sending no top-level cursor", async () => {
    const pageTwoCursor = 'cursor_page-02';
    const firstPage = { ...FILLS, nextCursor: pageTwoCursor };
    const secondPage = {
      ...FILLS,
      items: [fillItem('2')],
    };
    const ready = queryServer((request) => {
      if (request.kind !== 'query') return undefined;
      const { cursor } = z
        .looseObject({ cursor: z.string().optional() })
        .parse(request.query.arguments);
      if (cursor === undefined) return normalized(firstPage);
      return cursor === pageTwoCursor ? normalized(secondPage) : undefined;
    });
    const { client } = await connect(ready.config);

    const first = await callQuery(client, { kind: 'books.fills.list', arguments: { limit: 1 } });
    const { nextCursor } = z
      .object({ result: z.object({ nextCursor: z.string() }) })
      .parse(first.structuredContent).result;
    const second = await callQuery(client, {
      kind: 'books.fills.list',
      arguments: { limit: 1, cursor: nextCursor },
    });

    expect([first.structuredContent, second.structuredContent]).toEqual(
      [firstPage, secondPage].map((page) => ({
        tool: 'stendar_query',
        operation: 'books.fills.list',
        outcome: 'succeeded',
        result: page,
        wait: null,
        continuation: null,
        next: null,
      })),
    );
    const queries = queriesOf(ready.daemon.requests);
    expect(queries.map((query) => query.arguments)).toEqual([
      { limit: 1 },
      { limit: 1, cursor: pageTwoCursor },
    ]);
    expect(queries.map((query) => Object.hasOwn(query, 'cursor'))).toEqual([false, false]);
  });

  it('returns OPERATION_UNKNOWN with a kind field issue and runs no query for a kind the runtime will not describe to the agent', async () => {
    const ready = queryServer((request) =>
      request.kind === 'describe' && request.operationId === 'identity.credentials.list'
        ? ok({ kind: 'operation-unavailable' })
        : undefined,
    );
    const { client } = await connect(ready.config);

    const result = await callQuery(client, { kind: 'identity.credentials.list' });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({
      tool: 'stendar_query',
      operation: 'identity.credentials.list',
      outcome: 'rejected',
      error: {
        code: 'OPERATION_UNKNOWN',
        retryable: false,
        fieldIssues: [
          {
            revision: 'field-issue.v1',
            kind: 'field-issue',
            path: ['kind'],
            code: 'OPERATION_UNKNOWN',
            message: 'query kind is not available',
          },
        ],
      },
      next: null,
    });
    expect(queriesOf(ready.daemon.requests)).toEqual([]);
  });

  it('names the agent kind input in a runtime queryKind field issue and passes arguments field issues and retryability through', async () => {
    const issue = (path: readonly (string | number)[], code: string) => ({
      revision: 'field-issue.v1',
      kind: 'field-issue',
      path,
      code,
      message: 'the runtime refused this field',
    });
    const ready = queryServer((request) =>
      request.kind === 'query'
        ? ok({
            revision: 'invocation-rejected.v1',
            kind: 'invocation-rejected',
            code: 'INPUT_INVALID',
            retryable: true,
            fieldIssues: [
              issue(['queryKind'], 'OPERATION_UNKNOWN'),
              issue(['arguments', 'limit'], 'TOO_LARGE'),
            ],
            nextActions: [],
            trace,
          })
        : undefined,
    );
    const { client } = await connect(ready.config);

    const result = await callQuery(client, {
      kind: 'books.fills.list',
      arguments: { limit: 5000 },
    });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({
      tool: 'stendar_query',
      operation: 'books.fills.list',
      outcome: 'rejected',
      error: {
        code: 'INPUT_INVALID',
        retryable: true,
        fieldIssues: [
          issue(['kind'], 'OPERATION_UNKNOWN'),
          issue(['arguments', 'limit'], 'TOO_LARGE'),
        ],
      },
      next: null,
    });
  });

  it('returns a stale-digest rejection with a stendar_query refresh step and describes the kind again on the next call', async () => {
    let stale = true;
    const ready = queryServer((request) => {
      if (request.kind !== 'query') return undefined;
      if (!stale) return normalized(FILLS);
      stale = false;
      return ok({
        revision: 'invocation-rejected.v1',
        kind: 'invocation-rejected',
        code: 'OPERATION_DIGEST_STALE',
        retryable: false,
        fieldIssues: [],
        currentContract: reference('books.fills.list', 'c'),
        nextActions: [
          {
            revision: 'safe-next-action.v1',
            kind: 'refresh-contract',
            operation: reference('books.fills.list', 'c'),
          },
        ],
        trace,
      });
    });
    const { client } = await connect(ready.config);

    const rejected = await callQuery(client, { kind: 'books.fills.list' });
    const retried = await callQuery(client, { kind: 'books.fills.list' });

    expect(rejected.isError).toBe(true);
    expect(rejected.structuredContent).toEqual({
      tool: 'stendar_query',
      operation: 'books.fills.list',
      outcome: 'rejected',
      error: { code: 'OPERATION_DIGEST_STALE', retryable: false, fieldIssues: [] },
      next: { kind: 'refresh-contract', tool: 'stendar_query' },
    });
    expect(retried.isError).not.toBe(true);
    expect(
      ready.daemon.requests.filter(
        (request) => request.kind === 'describe' && request.operationId === 'books.fills.list',
      ),
    ).toHaveLength(2);
  });

  it('reports a query disclosure failure as a rejected call with its stable code and no next step', async () => {
    const ready = queryServer((request) =>
      request.kind === 'query'
        ? ok({
            revision: 'disclosure-failure.v1',
            kind: 'disclosure-failure',
            code: 'DISCLOSURE_FAILED',
            diagnosticReference: 'diagnostic_01',
            trace,
          })
        : undefined,
    );
    const { client } = await connect(ready.config);

    const result = await callQuery(client, { kind: 'books.fills.list' });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      outcome: 'rejected',
      error: { code: 'DISCLOSURE_FAILED', retryable: false, fieldIssues: [] },
      next: null,
    });
  });

  it('returns arguments the runtime refuses as too large as a REQUEST_BODY_TOO_LARGE rejection that a retry does not help', async () => {
    const ready = queryServer((request) =>
      request.kind === 'query'
        ? {
            status: 413,
            body: {
              kind: 'protocol-error',
              code: 'REQUEST_BODY_TOO_LARGE',
              message: 'request body is too large',
            },
          }
        : undefined,
    );
    const { client } = await connect(ready.config);

    const result = await callQuery(client, {
      kind: 'books.fills.list',
      arguments: { note: 'x'.repeat(70_000) },
    });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({
      tool: 'stendar_query',
      operation: 'books.fills.list',
      outcome: 'rejected',
      error: { code: 'REQUEST_BODY_TOO_LARGE', retryable: false, fieldIssues: [] },
      next: null,
    });
  });

  it('describes a query kind once per catalog revision and again when the revision changes', async () => {
    const ready = queryServer();
    const { client } = await connect(ready.config);
    const described = () =>
      ready.daemon.requests.filter(
        (request) => request.kind === 'describe' && request.operationId === 'books.fills.list',
      );

    await callQuery(client, { kind: 'books.fills.list' });
    await callQuery(client, { kind: 'books.fills.list' });
    expect(described()).toHaveLength(1);

    ready.state.catalogRevision = 'catalog_test_2';
    ready.state.character = 'b';
    await callQuery(client, { kind: 'books.fills.list' });

    expect(described()).toHaveLength(2);
    expect(queriesOf(ready.daemon.requests).at(-1)?.contractDigest).toBe(digest('b'));
  });
});

const NOW = new Date('2026-10-24T12:00:00.000Z');
const ACTION_WAIT = {
  recordType: 'action',
  recordId: ACTION_ID,
  lastObservedVersion: 3,
  durationMs: 60_000,
} as const;
const actionRecord = {
  revision: 'durable-record-reference.v1',
  kind: 'durable-record-reference',
  recordType: 'action',
  recordId: ACTION_ID,
} as const;
const version = (value: number) => ({
  revision: 'record-version.v1',
  kind: 'record-version',
  value,
});
const ACTION = {
  kind: 'visible',
  action: actionDto({ state: 'awaiting_approval', version: 3 }),
};

const waitingDaemon =
  (outcome: (request: Extract<ClientProtocolRequest, { kind: 'wait' }>) => unknown) =>
  (request: ClientProtocolRequest): ClientProtocolTransportResponse | undefined => {
    if (request.kind === 'wait') return ok(outcome(request));
    if (request.kind === 'query') return normalized(ACTION);
    return undefined;
  };

const unchangedAfter =
  (continuationAfterMs: number) => (request: Extract<ClientProtocolRequest, { kind: 'wait' }>) => ({
    kind: 'record-unchanged',
    record: request.wait.record,
    version: request.wait.lastObservedVersion,
    continuationAfterMs,
  });

const waitServer = (outcome: Parameters<typeof waitingDaemon>[0]) => {
  const ready = queryServer(waitingDaemon(outcome));
  return { ...ready, config: { ...ready.config, now: () => NOW } };
};

const waitsOf = (requests: readonly ClientProtocolRequest[]) =>
  requests.flatMap((request) => (request.kind === 'wait' ? [request.wait] : []));

describe('stendar_query wait', () => {
  it('waits for at most the runtime maximumWaitMs on the record and version the agent named', async () => {
    const ready = waitServer(unchangedAfter(0));
    const { client } = await connect(ready.config);

    await callQuery(client, {
      kind: 'action.read',
      arguments: { actionId: ACTION_ID },
      wait: ACTION_WAIT,
    });
    await callQuery(client, {
      kind: 'action.read',
      arguments: { actionId: ACTION_ID },
      wait: { ...ACTION_WAIT, durationMs: 250 },
    });

    expect(waitsOf(ready.daemon.requests)).toEqual([
      {
        record: actionRecord,
        lastObservedVersion: version(3),
        durationMs: 1000,
        requestId: matching.any(String),
      },
      {
        record: actionRecord,
        lastObservedVersion: version(3),
        durationMs: 250,
        requestId: matching.any(String),
      },
    ]);
  });

  it.each([
    ['2026-07-28', MODERN],
    ['2025-06-18', LEGACY],
  ] as const)(
    'refuses a zero-length wait with an input issue at wait.durationMs before reaching the runtime on %s',
    async (_revision, clientOptions) => {
      const ready = waitServer(unchangedAfter(0));
      const { client } = await connect(ready.config, clientOptions);

      const result = await callQuery(client, {
        kind: 'action.read',
        arguments: { actionId: ACTION_ID },
        wait: { ...ACTION_WAIT, durationMs: 0 },
      });

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toBeUndefined();
      expect(textOf(result)).toMatch(/^Input validation error: .*\bwait\.durationMs: /u);
      expect(ready.daemon.requests).toEqual([]);
    },
  );

  it('carries one fresh request ID per tool call on both its wait and its query', async () => {
    const ready = waitServer(unchangedAfter(0));
    const { client } = await connect(ready.config);

    await callQuery(client, {
      kind: 'action.read',
      arguments: { actionId: ACTION_ID },
      wait: ACTION_WAIT,
    });
    await callQuery(client, {
      kind: 'action.read',
      arguments: { actionId: ACTION_ID },
      wait: ACTION_WAIT,
    });

    const waits = waitsOf(ready.daemon.requests).map((wait) => wait.requestId);
    const queries = queriesOf(ready.daemon.requests).map((query) => query.requestId);
    expect(queries).toEqual(waits);
    expect(new Set(waits).size).toBe(2);
  });

  it('returns record-unchanged with the version, the read result, and a continuation from that version after the runtime delay', async () => {
    const ready = waitServer(unchangedAfter(400));
    const { client } = await connect(ready.config);

    const result = await callQuery(client, {
      kind: 'action.read',
      arguments: { actionId: ACTION_ID },
      wait: ACTION_WAIT,
    });

    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toEqual({
      tool: 'stendar_query',
      operation: 'action.read',
      outcome: 'succeeded',
      result: ACTION,
      wait: { kind: 'record-unchanged', recordType: 'action', recordId: ACTION_ID, version: 3 },
      continuation: {
        notBefore: '2026-10-24T12:00:00.400Z',
        suggestedWaitMs: 1000,
        maximumWaitMs: 1000,
        wait: {
          recordType: 'action',
          recordId: ACTION_ID,
          lastObservedVersion: 3,
          durationMs: 1000,
        },
      },
      next: null,
    });
  });

  it.each([
    ['another record', { record: { ...actionRecord, recordId: `act_${'9'.repeat(32)}` } }],
    ['another type of record', { record: { ...actionRecord, recordType: 'control-change' } }],
  ])(
    'rejects an answer about %s, and reads and continues nothing from it',
    async (_name, answered) => {
      for (const observed of [
        { kind: 'record-changed', version: version(4), value: null },
        { kind: 'record-unchanged', version: version(3), continuationAfterMs: 0 },
      ]) {
        const ready = waitServer(() => ({ ...observed, ...answered }));
        const { client } = await connect(ready.config);

        const result = await callQuery(client, {
          kind: 'action.read',
          arguments: { actionId: ACTION_ID },
          wait: ACTION_WAIT,
        });

        expect(result.isError).toBe(true);
        expect(result.structuredContent).toMatchObject({
          outcome: 'rejected',
          error: { code: 'MALFORMED_RESPONSE' },
          next: null,
        });
        expect(waitsOf(ready.daemon.requests)).toHaveLength(1);
        expect(queriesOf(ready.daemon.requests)).toEqual([]);
      }
    },
  );

  it('returns record-changed with the new version and a continuation from the new version at once', async () => {
    const ready = waitServer((request) => ({
      kind: 'record-changed',
      record: request.wait.record,
      version: version(5),
      value: null,
    }));
    const { client } = await connect(ready.config);

    const result = await callQuery(client, {
      kind: 'action.read',
      arguments: { actionId: ACTION_ID },
      wait: ACTION_WAIT,
    });

    expect(result.structuredContent).toMatchObject({
      outcome: 'succeeded',
      wait: { kind: 'record-changed', recordType: 'action', recordId: ACTION_ID, version: 5 },
      continuation: {
        notBefore: '2026-10-24T12:00:00.000Z',
        suggestedWaitMs: 1000,
        maximumWaitMs: 1000,
        wait: {
          recordType: 'action',
          recordId: ACTION_ID,
          lastObservedVersion: 5,
          durationMs: 1000,
        },
      },
    });
  });

  it('returns a rejected wait with its code and field issues and runs no query', async () => {
    const issue = {
      revision: 'field-issue.v1',
      kind: 'field-issue',
      path: ['record'],
      code: 'OPERATION_UNKNOWN',
      message: 'record is not available',
    };
    const ready = waitServer(() => ({
      revision: 'invocation-rejected.v1',
      kind: 'invocation-rejected',
      code: 'OPERATION_UNKNOWN',
      retryable: false,
      fieldIssues: [issue],
      nextActions: [],
      trace,
    }));
    const { client } = await connect(ready.config);

    const result = await callQuery(client, {
      kind: 'action.read',
      arguments: { actionId: ACTION_ID },
      wait: ACTION_WAIT,
    });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({
      tool: 'stendar_query',
      operation: 'action.read',
      outcome: 'rejected',
      error: { code: 'OPERATION_UNKNOWN', retryable: false, fieldIssues: [issue] },
      next: null,
    });
    expect(queriesOf(ready.daemon.requests)).toEqual([]);
  });

  it('keeps the described query contract cached when the wait facility rejects with a refresh step', async () => {
    let rejectWait = true;
    const ready = waitServer((request) => {
      if (!rejectWait) return unchangedAfter(0)(request);
      rejectWait = false;
      return {
        revision: 'invocation-rejected.v1',
        kind: 'invocation-rejected',
        code: 'OPERATION_DIGEST_STALE',
        retryable: false,
        fieldIssues: [],
        currentContract: reference('action.read', 'c'),
        nextActions: [
          {
            revision: 'safe-next-action.v1',
            kind: 'refresh-contract',
            operation: reference('action.read', 'c'),
          },
        ],
        trace,
      };
    });
    const { client } = await connect(ready.config);

    const rejected = await callQuery(client, { kind: 'action.read', wait: ACTION_WAIT });
    await callQuery(client, { kind: 'action.read', wait: ACTION_WAIT });

    expect(rejected.structuredContent).toMatchObject({
      outcome: 'rejected',
      error: { code: 'OPERATION_DIGEST_STALE' },
      next: null,
    });
    expect(
      ready.daemon.requests.filter(
        (request) => request.kind === 'describe' && request.operationId === 'action.read',
      ),
    ).toHaveLength(1);
  });

  it('rejects a kind the runtime will not describe before it waits', async () => {
    const outcome = waitingDaemon(unchangedAfter(0));
    const ready = queryServer((request) =>
      request.kind === 'describe' ? ok({ kind: 'operation-unavailable' }) : outcome(request),
    );
    const { client } = await connect(ready.config);

    const result = await callQuery(client, {
      kind: 'identity.credentials.list',
      wait: ACTION_WAIT,
    });

    expect(result.structuredContent).toMatchObject({
      outcome: 'rejected',
      error: { code: 'OPERATION_UNKNOWN' },
    });
    expect(waitsOf(ready.daemon.requests)).toEqual([]);
  });
});

const recoveringServer = (recovered: unknown) => {
  const ready = queryServer((request) => (request.kind === 'recover' ? ok(recovered) : undefined));
  return { ...ready, config: { ...ready.config, now: () => NOW } };
};

const recoveriesOf = (requests: readonly ClientProtocolRequest[]) =>
  requests.flatMap((request) => (request.kind === 'recover' ? [request.recovery] : []));

const RECOVER_PROPOSAL = { kind: 'action.propose', recover: { idempotencyKey: 'propose-key-01' } };

describe('stendar_query recover', () => {
  it('asks the runtime for the record of the named operation and idempotencyKey and invokes nothing', async () => {
    const ready = recoveringServer({ kind: 'record-unknown' });
    const { client } = await connect(ready.config);

    await callQuery(client, RECOVER_PROPOSAL);

    expect(recoveriesOf(ready.daemon.requests)).toEqual([
      {
        operationId: 'action.propose',
        idempotencyKey: 'propose-key-01',
        requestId: matching.any(String),
      },
    ]);
    expect(invocationsOf(ready.daemon.requests)).toEqual([]);
    expect(queriesOf(ready.daemon.requests)).toEqual([]);
  });

  it('returns the recovered record and version with a continuation that waits on that record', async () => {
    const ready = recoveringServer({
      kind: 'record-recovered',
      record: actionRecord,
      version: version(2),
    });
    const { client } = await connect(ready.config);

    const result = await callQuery(client, RECOVER_PROPOSAL);

    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toEqual({
      tool: 'stendar_query',
      operation: 'action.propose',
      outcome: 'succeeded',
      result: { kind: 'record-recovered', recordType: 'action', recordId: ACTION_ID, version: 2 },
      wait: null,
      continuation: {
        notBefore: NOW.toISOString(),
        suggestedWaitMs: 1000,
        maximumWaitMs: 1000,
        wait: {
          recordType: 'action',
          recordId: ACTION_ID,
          lastObservedVersion: 2,
          durationMs: 1000,
        },
      },
      next: null,
    });
  });

  it('refuses recover combined with wait without reaching the runtime', async () => {
    const ready = recoveringServer({ kind: 'record-unknown' });
    const { client } = await connect(ready.config);

    const result = await callQuery(client, { ...RECOVER_PROPOSAL, wait: ACTION_WAIT });

    expect(result.isError).toBe(true);
    expect(ready.daemon.requests).toEqual([]);
  });

  it('refuses recover combined with query arguments without reaching the runtime', async () => {
    const ready = recoveringServer({ kind: 'record-unknown' });
    const { client } = await connect(ready.config);

    const result = await callQuery(client, { ...RECOVER_PROPOSAL, arguments: { cursor: 'c1' } });

    expect(result.isError).toBe(true);
    expect(ready.daemon.requests).toEqual([]);
  });

  it('rejects the check as unavailable and sends no recovery when the runtime offers no recover facility', async () => {
    const ready = recoveringServer({ kind: 'record-unknown' });
    ready.state.facilities = ['describe', 'invoke', 'query', 'wait', 'ceremony'];
    const { client } = await connect(ready.config);

    const result = await callQuery(client, RECOVER_PROPOSAL);

    expect(result.structuredContent).toEqual({
      tool: 'stendar_query',
      operation: 'action.propose',
      outcome: 'rejected',
      error: { code: 'OPERATION_UNAVAILABLE', retryable: false, fieldIssues: [] },
      next: null,
    });
    expect(recoveriesOf(ready.daemon.requests)).toEqual([]);
  });

  it('sends a recovery for exactly the registered operations whose contract recovers by idempotencyKey, and refuses recover for every other one without reaching the runtime', async () => {
    const observed = [];
    for (const { operationId } of registration.snapshot.operations) {
      const ready = recoveringServer({ kind: 'record-unknown' });
      const { client } = await connect(ready.config);
      const result = await callQuery(client, {
        kind: operationId,
        recover: { idempotencyKey: 'recover-key-01' },
      });
      observed.push({
        operationId,
        recovered: recoveriesOf(ready.daemon.requests).map((recovery) => recovery.operationId),
        answer: result.structuredContent,
      });
    }

    expect(observed).toEqual(
      registration.snapshot.operations.map(({ operationId }) =>
        registration.resolve(operationId)?.contract.lifecycle.recovery.kind ===
        'idempotency-binding'
          ? {
              operationId,
              recovered: [operationId],
              answer: matching.objectContaining({ outcome: 'succeeded' }),
            }
          : {
              operationId,
              recovered: [],
              answer: matching.objectContaining({
                outcome: 'rejected',
                error: matching.objectContaining({
                  fieldIssues: [matching.objectContaining({ path: ['recover'] })],
                }),
              }),
            },
      ),
    );
  });

  it('rejects the check as a malformed runtime answer, never as an operation without a key lookup, and sends no recovery when the described lifecycle does not parse', async () => {
    const ready = queryServer((request) => {
      if (request.kind === 'describe' && request.operationId === 'action.propose') {
        return ok({
          kind: 'operation-described',
          contract: reference('action.propose', 'a'),
          artifact: { lifecycle: { recovery: { kind: 'unknown-recovery' } } },
        });
      }
      return request.kind === 'recover' ? ok({ kind: 'record-unknown' }) : undefined;
    });
    const { client } = await connect(ready.config);

    const result = await callQuery(client, RECOVER_PROPOSAL);

    expect(result.structuredContent).toEqual({
      tool: 'stendar_query',
      operation: 'action.propose',
      outcome: 'rejected',
      error: { code: 'MALFORMED_RESPONSE', retryable: true, fieldIssues: [] },
      next: null,
    });
    expect(recoveriesOf(ready.daemon.requests)).toEqual([]);
  });

  it('refuses recover of an emergency stop with a field issue that names authority.emergency.list as the check', async () => {
    const ready = recoveringServer({ kind: 'record-unknown' });
    const { client } = await connect(ready.config);

    const result = await callQuery(client, {
      kind: 'authority.emergency.stop',
      recover: { idempotencyKey: 'stop-key-01' },
    });

    expect(result.structuredContent).toEqual({
      tool: 'stendar_query',
      operation: 'authority.emergency.stop',
      outcome: 'rejected',
      error: {
        code: 'INPUT_INVALID',
        retryable: false,
        fieldIssues: [
          {
            revision: 'field-issue.v1',
            kind: 'field-issue',
            path: ['recover'],
            code: 'INPUT_INVALID',
            message:
              'This operation cannot be looked up by idempotencyKey. Check it with stendar_query of authority.emergency.list.',
          },
        ],
      },
      next: null,
    });
  });
});

describe('stendar_query text', () => {
  it('projects a read result into text with scalar fields at the top level and one level down and code and reason fields at every depth', async () => {
    const nested = {
      kind: 'visible',
      action: heldAction({
        version: 4,
        blocker: {
          code: 'EMERGENCY_STOP',
          message: 'stopped',
          details: {
            reason: 'self',
            note: 'n',
            other: [{ code: 'STOPPED', note: 'n' }, { note: 'n' }],
          },
        },
      }),
    };
    const ready = queryServer((request) =>
      request.kind === 'query' ? normalized(nested) : undefined,
    );
    const { client } = await connect(ready.config);

    const result = await callQuery(client, {
      kind: 'action.read',
      arguments: { actionId: ACTION_ID },
    });

    expect(result.structuredContent).toMatchObject({ result: nested });
    const text = textOf(result);
    expect(text).toBe(JSON.stringify(JSON.parse(text)));
    expect(JSON.parse(text)).toEqual({
      tool: 'stendar_query',
      operation: 'action.read',
      outcome: 'succeeded',
      result: {
        kind: 'visible',
        action: {
          id: ACTION_ID,
          version: 4,
          planId: PLAN_ID,
          planDigest: PLAN_DIGEST,
          state: 'awaiting_approval',
          terminalCause: null,
          pendingReason: null,
          financialResult: null,
          objectiveMet: null,
          blocker: {
            code: 'EMERGENCY_STOP',
            details: { reason: 'self', other: [{ code: 'STOPPED' }] },
          },
        },
      },
      wait: null,
      continuation: null,
      next: null,
    });
  });

  it('keeps a field named code or reason whole in the text at any depth even when its value is an object', async () => {
    const reason = { kind: 'venue', venueCode: 'REJECTED' };
    const deep = {
      kind: 'visible',
      action: heldAction({
        blocker: { code: 'EMERGENCY_STOP', message: 'stopped', details: { reason, note: 'n' } },
      }),
    };
    const ready = queryServer((request) =>
      request.kind === 'query' ? normalized(deep) : undefined,
    );
    const { client } = await connect(ready.config);

    const result = await callQuery(client, {
      kind: 'action.read',
      arguments: { actionId: ACTION_ID },
    });

    expect(JSON.parse(textOf(result))).toMatchObject({
      result: { action: { blocker: { code: 'EMERGENCY_STOP', details: { reason } } } },
    });
    expect(textOf(result)).not.toContain('note');
  });

  it('keeps only the wait outcome and the continuation in the text of an unchanged wait while structuredContent keeps the result', async () => {
    const ready = waitServer(unchangedAfter(400));
    const { client } = await connect(ready.config);

    const result = await callQuery(client, {
      kind: 'action.read',
      arguments: { actionId: ACTION_ID },
      wait: ACTION_WAIT,
    });

    expect(result.structuredContent).toMatchObject({ result: ACTION });
    expect(JSON.parse(textOf(result))).toEqual({
      tool: 'stendar_query',
      operation: 'action.read',
      outcome: 'succeeded',
      wait: { kind: 'record-unchanged', recordType: 'action', recordId: ACTION_ID, version: 3 },
      continuation: {
        notBefore: '2026-10-24T12:00:00.400Z',
        suggestedWaitMs: 1000,
        maximumWaitMs: 1000,
        wait: {
          recordType: 'action',
          recordId: ACTION_ID,
          lastObservedVersion: 3,
          durationMs: 1000,
        },
      },
      next: null,
    });
  });

  it("keeps each doctor.read part's step and subject and the agent view's final line in the text", async () => {
    const agentView = {
      view: 'agent',
      parts: [
        {
          kind: 'clock',
          state: 'clock_uncertain',
          cause: 'clock_behind',
          needsAction: true,
          step: 'Correct the host clock.',
        },
        {
          kind: 'capability_family',
          subjectId: 'exchange-execution',
          state: 'unavailable',
          cause: 'family_unavailable',
          needsAction: false,
        },
        {
          kind: 'enrollment',
          state: 'enrollment_pending',
          cause: 'enrollment_pending',
          needsAction: true,
          step: 'Finish `stendar setup`. Run this yourself in a terminal. Never give the login passphrase, the unlock passphrase, or a key to an agent.',
        },
      ],
      finalLine:
        'Some parts are visible only to a human. A human runs `stendar doctor` to see them.',
    };
    const ready = queryServer((request) =>
      request.kind === 'query' ? normalized(agentView) : undefined,
    );
    const { client } = await connect(ready.config);

    const result = await callQuery(client, { kind: 'doctor.read' });

    expect(JSON.parse(textOf(result))).toMatchObject({
      operation: 'doctor.read',
      outcome: 'succeeded',
      result: agentView,
    });
  });

  it('writes a rejected query envelope whole into its text', async () => {
    const ready = queryServer((request) =>
      request.kind === 'describe' ? ok({ kind: 'operation-unavailable' }) : undefined,
    );
    const { client } = await connect(ready.config);

    const result = await callQuery(client, { kind: 'identity.credentials.list' });

    expect(JSON.parse(textOf(result))).toEqual(result.structuredContent);
  });
});

describe('stendar_capabilities adapter blockers', () => {
  it('reports runtime_locked naming sudo stendar daemon unlock without reaching a locked system runtime', async () => {
    const ready = readyServer({ systemInstallation: () => true, runtimeLocked: () => true });
    const { client } = await connect(ready.config);

    const result = await callCapabilities(client);

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual(
      blocked(
        { code: 'runtime_locked', retryable: false },
        {
          kind: 'human-command',
          command: 'sudo stendar daemon unlock',
          secretGuidance: SECRET_GUIDANCE,
        },
      ),
    );
    expect(ready.daemon.requests).toEqual([]);
  });

  it('reads the agent credential from its own account home on a system install, not from the service config directory', async () => {
    const ready = readyServer({ systemInstallation: () => true, runtimeLocked: () => false });
    const home = join(ready.world.root, 'agent-home');
    const ownDirectory = join(home, '.config', 'stendar', 'agent-credentials');
    mkdirSync(ownDirectory, { recursive: true, mode: 0o700 });
    chmodSync(ownDirectory, 0o700);
    const ownSecret = agentSecret();
    writeFileSync(join(ownDirectory, `${CREDENTIAL}.credential`), `${ownSecret}\n`, {
      mode: 0o600,
    });
    const { client } = await connect({ ...ready.config, accountHome: () => home });

    await callCapabilities(client);

    expect(ready.daemon.credentials).toEqual([{ kind: 'non-human-credential', secret: ownSecret }]);
  });

  it('reports credential_not_configured without reaching the runtime when no credential is named', async () => {
    const ready = readyServer({ credentialName: undefined });
    const { client } = await connect(ready.config);

    const result = await callCapabilities(client);

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual(
      blocked({ code: 'credential_not_configured', retryable: false }, SETUP),
    );
    expect(JSON.parse(textOf(result))).toEqual(result.structuredContent);
    expect(ready.daemon.requests).toEqual([]);
  });

  it.each([
    [
      'missing',
      (world: ReturnType<typeof installation>) => {
        rmSync(join(world.config, 'agent-credentials', `${CREDENTIAL}.credential`));
      },
    ],
    [
      'not_owner_only',
      (world: ReturnType<typeof installation>) => {
        world.writeSecret(agentSecret(), 0o644);
      },
    ],
    [
      'malformed',
      (world: ReturnType<typeof installation>) => {
        world.writeSecret('not-a-credential');
      },
    ],
  ] as const)(
    'reports credential_file_invalid with reason %s without reaching the runtime',
    async (reason, damage) => {
      const ready = readyServer();
      damage(ready.world);
      const { client } = await connect(ready.config);

      const result = await callCapabilities(client);

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toEqual(
        blocked({ code: 'credential_file_invalid', reason, retryable: false }, SETUP),
      );
      expect(ready.daemon.requests).toEqual([]);
    },
  );

  it('reports runtime_trust_invalid with the doctor step when the published trust record is malformed', async () => {
    const ready = readyServer();
    assert(Reflect.deleteProperty(ready.config, 'connect'));
    writeFileSync(join(ready.world.config, 'installation-trust.json'), 'not-json', { mode: 0o600 });
    const { client } = await connect(ready.config);

    const result = await callCapabilities(client);

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual(
      blocked({ code: 'runtime_trust_invalid', retryable: false }, DOCTOR),
    );
  });

  it('reports runtime_trust_invalid with the doctor step when the runtime presents an unpinned identity', async () => {
    const daemon = recordingDaemon(async () => {
      throw new ClientProtocolError({
        status: 0,
        code: 'INSTALLATION_IDENTITY_MISMATCH',
        message: 'installation identity does not match the trust record',
      });
    });
    const { client } = await connect(readyServer({ connect: daemon.connect }).config);

    const result = await callCapabilities(client);

    expect(result.structuredContent).toEqual(
      blocked({ code: 'runtime_trust_invalid', retryable: false }, DOCTOR),
    );
  });

  it('reports runtime_trust_invalid with the doctor step when a layout override is not absolute', async () => {
    const ready = readyServer();
    const { client } = await connect({
      ...ready.config,
      env: { ...ready.world.env, STENDAR_LOCAL_RUNTIME_STATE_DIR: 'relative/state' },
    });

    const result = await callCapabilities(client);

    expect(result.structuredContent).toEqual(
      blocked({ code: 'runtime_trust_invalid', retryable: false }, DOCTOR),
    );
    expect(ready.daemon.requests).toEqual([]);
  });

  it('reports a profile record path too long to read as runtime_trust_invalid with the doctor step', async () => {
    const ready = readyServer();
    const { client } = await connect({
      ...ready.config,
      env: { ...ready.world.env, STENDAR_LOCAL_RUNTIME_CONFIG_DIR: `/${'a'.repeat(5000)}` },
    });

    const result = await callCapabilities(client);

    expect(result.structuredContent).toEqual(
      blocked({ code: 'runtime_trust_invalid', retryable: false }, DOCTOR),
    );
    expect(ready.daemon.requests).toEqual([]);
  });

  it('reports an unexpected credential file failure with a fixed message that omits the credential path and name', async () => {
    const ready = readyServer();
    const pathMaximumBytes = 4096;
    const credentialSuffix = join('agent-credentials', `${CREDENTIAL}.credential`);
    let config = ready.world.root;
    const configBytes = pathMaximumBytes - Buffer.byteLength(credentialSuffix) - 1;
    while (Buffer.byteLength(config) < configBytes) {
      const room = configBytes - Buffer.byteLength(config) - 1;
      config = join(config, 'd'.repeat(Math.max(1, Math.min(200, room))));
    }
    mkdirSync(join(config, 'agent-credentials'), { recursive: true, mode: 0o700 });
    const { client } = await connect({
      ...ready.config,
      env: { ...ready.world.env, STENDAR_LOCAL_RUNTIME_CONFIG_DIR: config },
    });

    const result = await callCapabilities(client);

    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe('agent credential file could not be read');
  });
});

describe('stendar_capabilities on a locked user installation', () => {
  it.each(['same-user', 'agent-computer'] as const)(
    'reports runtime_locked naming stendar daemon unlock on the %s profile without reaching the runtime',
    async (profile) => {
      const ready = readyServer({
        host: hostFacts({
          processStartTime: (pid: number) =>
            pid === RECORDED_PID ? RECORDED_START_TICKS : undefined,
        }),
      });
      if (profile === 'agent-computer') {
        writeFileSync(
          join(ready.world.config, 'install-profile.json'),
          `${JSON.stringify({
            version: 'install-profile.v1',
            profile,
            stateDirectory: ready.world.state,
          })}\n`,
        );
      }
      writeRunRecord(ready.world.state, { end: { kind: 'started' } });
      mkdirSync(join(ready.world.state, 'ipc'), { mode: 0o700 });
      writeFileSync(join(ready.world.state, 'ipc', 'runtime-locked'), '{}\n', { mode: 0o600 });
      const { client } = await connect(ready.config);

      const result = await callCapabilities(client);

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toEqual(
        blocked(
          { code: 'runtime_locked', retryable: false },
          {
            kind: 'human-command',
            command: 'stendar daemon unlock',
            secretGuidance: SECRET_GUIDANCE,
          },
        ),
      );
      expect(ready.daemon.requests).toEqual([]);
    },
  );

  it('reaches the runtime when the lock marker outlived a daemon that no longer runs', async () => {
    const ready = readyServer();
    writeRunRecord(ready.world.state, { end: { kind: 'started' } });
    mkdirSync(join(ready.world.state, 'ipc'), { mode: 0o700 });
    writeFileSync(join(ready.world.state, 'ipc', 'runtime-locked'), '{}\n', { mode: 0o600 });
    const { client } = await connect(ready.config);

    const result = await callCapabilities(client);

    expect(result.isError).not.toBe(true);
    expect(ready.daemon.requests).not.toEqual([]);
  });
});

describe('stendar_capabilities runtime_unreachable run state', () => {
  it.each([
    {
      runState: 'never_started',
      step: SETUP_OR_DAEMON_START,
      arrange: () => undefined,
      host: {},
    },
    {
      runState: 'not_started_since_restart',
      step: DAEMON_START,
      arrange: (state: string) => {
        writeRunRecord(state, { boot: EARLIER_BOOT, end: { kind: 'started' } });
      },
      host: {},
    },
    {
      runState: 'stopped',
      step: DAEMON_START,
      arrange: (state: string) => {
        writeRunRecord(state, { end: { kind: 'stopped' } });
      },
      host: {},
    },
    {
      runState: 'exited_unexpectedly',
      step: DOCTOR,
      arrange: (state: string) => {
        writeRunRecord(state, { end: { kind: 'started' } });
      },
      host: {},
    },
    {
      runState: 'not_responding',
      step: DOCTOR,
      arrange: (state: string) => {
        writeRunRecord(state, { end: { kind: 'started' } });
      },
      host: {
        processStartTime: (pid: number) =>
          pid === RECORDED_PID ? RECORDED_START_TICKS : undefined,
      },
    },
    {
      runState: 'failed_to_start',
      step: DOCTOR,
      arrange: (state: string) => {
        writeRunRecord(state, { end: { kind: 'failed_to_start', reason: 'untyped' } });
      },
      host: {},
    },
  ])(
    'reports run state $runState and the one step a human takes for it when the daemon socket refuses the connection',
    async ({ runState, step, arrange, host }) => {
      const ready = readyServer({ connect: refusingConnector(), host: hostFacts(host) });
      arrange(ready.world.state);
      const { client } = await connect(ready.config);

      const result = await callCapabilities(client);

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toEqual(
        blocked({ code: 'runtime_unreachable', runState, retryable: false }, step),
      );
      expect(JSON.parse(textOf(result))).toEqual(result.structuredContent);
    },
  );
});

describe('stendar_capabilities runtime_unreachable under WSL', () => {
  it.each([
    { runState: 'never_started', arrange: () => undefined },
    {
      runState: 'not_started_since_restart',
      arrange: (state: string) => {
        writeRunRecord(state, { boot: EARLIER_BOOT, end: { kind: 'started' } });
      },
    },
    {
      runState: 'stopped',
      arrange: (state: string) => {
        writeRunRecord(state, { end: { kind: 'stopped' } });
      },
    },
  ])(
    'names stendar doctor as the only step and keeps run state $runState under WSL',
    async ({ runState, arrange }) => {
      const ready = readyServer({
        connect: refusingConnector(),
        host: hostFacts({ kernelRelease: () => WSL_KERNEL }),
      });
      arrange(ready.world.state);
      const { client } = await connect(ready.config);

      const result = await callCapabilities(client);

      expect(result.structuredContent).toEqual(
        blocked({ code: 'runtime_unreachable', runState, retryable: false }, DOCTOR),
      );
    },
  );
});

describe('stendar_capabilities runtime_unreachable start failure', () => {
  it('reports failed_to_start without the start failure reason in the structured or text content', async () => {
    const ready = readyServer({ connect: refusingConnector() });
    writeRunRecord(ready.world.state, { end: { kind: 'failed_to_start', reason: 'untyped' } });
    const { client } = await connect(ready.config);

    const result = await callCapabilities(client);

    expect(result.structuredContent).toEqual(
      blocked(
        { code: 'runtime_unreachable', runState: 'failed_to_start', retryable: false },
        DOCTOR,
      ),
    );
    expect(textOf(result)).not.toContain('untyped');
    expect(textOf(result)).not.toContain('reason');
  });
});

describe('stendar_capabilities runtime_unreachable trust record', () => {
  it('gives no run state and names stendar doctor when the trust record was never published, even with a run record present', async () => {
    const ready = readyServer();
    assert(Reflect.deleteProperty(ready.config, 'connect'));
    writeRunRecord(ready.world.state, { end: { kind: 'stopped' } });
    const { client } = await connect(ready.config);

    const result = await callCapabilities(client);

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual(
      blocked({ code: 'runtime_unreachable', retryable: false }, DOCTOR),
    );
  });

  it('gives no run state and names stendar doctor when the published trust record is invalid, even with a run record present', async () => {
    const ready = readyServer();
    assert(Reflect.deleteProperty(ready.config, 'connect'));
    writeRunRecord(ready.world.state, { end: { kind: 'stopped' } });
    writeFileSync(join(ready.world.config, 'installation-trust.json'), 'not-json', { mode: 0o600 });
    const { client } = await connect(ready.config);

    const result = await callCapabilities(client);

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual(
      blocked({ code: 'runtime_trust_invalid', retryable: false }, DOCTOR),
    );
  });
});

describe('stendar_capabilities runtime_unreachable run record parsing', () => {
  it.each([
    {
      record: 'malformed',
      arrange: (state: string) => {
        writeRunRecordText(state, '{"version":"daemon-process.v1",');
      },
    },
    {
      record: 'with an unknown field',
      arrange: (state: string) => {
        const record: unknown = JSON.parse(runRecordText({ end: { kind: 'stopped' } }));
        writeRunRecordText(
          state,
          JSON.stringify({ ...z.object({}).loose().parse(record), extra: 1 }),
        );
      },
    },
    {
      record: 'oversized',
      arrange: (state: string) => {
        writeRunRecordText(
          state,
          `${runRecordText({ end: { kind: 'stopped' } }).trimEnd()}${' '.repeat(4096)}`,
        );
      },
    },
    {
      record: 'a directory',
      arrange: (state: string) => {
        mkdirSync(join(state, 'daemon-process.json'), { recursive: true });
      },
    },
  ])(
    'reports record_unreadable and names stendar doctor when the run record is $record',
    async ({ arrange }) => {
      const ready = readyServer({ connect: refusingConnector() });
      arrange(ready.world.state);
      const { client } = await connect(ready.config);

      const result = await callCapabilities(client);

      expect(result.structuredContent).toEqual(
        blocked(
          { code: 'runtime_unreachable', runState: 'record_unreadable', retryable: false },
          DOCTOR,
        ),
      );
    },
  );

  it('reads the run record only from the state directory of the layout whose socket it used', async () => {
    const ready = readyServer({ connect: refusingConnector() });
    const defaultLayout = resolveInstallationLayout({
      build: runningBuild,
      platform: 'linux',
      env: { HOME: ready.world.root },
      systemInstallation: () => false,
      profileRecord: () => ({ kind: 'absent' }),
    });
    if (defaultLayout.kind !== 'located') throw new Error('default test layout is not located');
    writeRunRecord(defaultLayout.stateDirectory, { end: { kind: 'stopped' } });
    writeRunRecord(join(ready.world.root, 'planted'), { end: { kind: 'stopped' } });
    const { client } = await connect(ready.config);

    const result = await callCapabilities(client);

    expect(result.structuredContent).toEqual(blocked(NEVER_STARTED, SETUP_OR_DAEMON_START));
  });
});

describe('stendar_query adapter blockers', () => {
  it('reports credential_not_configured for the requested kind without reaching the runtime', async () => {
    const ready = queryServer();
    const { client } = await connect({ ...ready.config, credentialName: undefined });

    const result = await callQuery(client, { kind: 'action.list' });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({
      tool: 'stendar_query',
      operation: 'action.list',
      outcome: 'blocked',
      error: { code: 'credential_not_configured', retryable: false },
      next: SETUP,
    });
    expect(ready.daemon.requests).toEqual([]);
  });

  it('reports runtime_unreachable with the run state and its step when the socket refuses the wait', async () => {
    const ready = queryServer((request) => {
      if (request.kind === 'wait') {
        throw connectFailed('ECONNREFUSED');
      }
      return undefined;
    });
    const { client } = await connect(ready.config);

    const result = await callQuery(client, { kind: 'action.read', wait: ACTION_WAIT });

    expect(result.structuredContent).toEqual({
      tool: 'stendar_query',
      operation: 'action.read',
      outcome: 'blocked',
      error: NEVER_STARTED,
      next: SETUP_OR_DAEMON_START,
    });
  });
});

describe('stendar_capabilities protocol errors', () => {
  it.each([
    ['AUTHENTICATION_REJECTED', 401, false, SETUP],
    ['AUTHENTICATION_REQUIRED', 401, false, SETUP],
    ['RATE_LIMITED', 429, true, null],
    ['REQUEST_TIMEOUT', 503, true, null],
    ['MALFORMED_RESPONSE', 500, true, null],
    ['UNSUPPORTED_PROTOCOL_MAJOR', 400, false, null],
  ] as const)(
    'returns %s as a rejected call with its retryability and next step',
    async (code, status, retryable, next) => {
      const daemon = recordingDaemon(async () => ({
        status,
        body: { kind: 'protocol-error', code, message: 'the runtime refused the request' },
      }));
      const { client } = await connect(readyServer({ connect: daemon.connect }).config);

      const result = await callCapabilities(client);

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toEqual({
        tool: 'stendar_capabilities',
        operation: 'capabilities',
        outcome: 'rejected',
        error: { code, retryable, fieldIssues: [] },
        next,
      });
    },
  );
});

describe('stendar MCP server secret handling', () => {
  it('never writes the credential secret or the credential name into a success, blocker, or rejection result', async () => {
    const ready = readyServer();
    const rejecting = recordingDaemon(async () => ({
      status: 401,
      body: {
        kind: 'protocol-error',
        code: 'AUTHENTICATION_REJECTED',
        message: 'authentication was rejected',
      },
    }));
    const results = [
      await callCapabilities((await connect(ready.config)).client),
      await callCapabilities(
        (await connect({ ...ready.config, connect: rejecting.connect })).client,
      ),
    ];
    const querying = queryDaemon(ready.state);
    results.push(
      await callQuery((await connect({ ...ready.config, connect: querying.connect })).client, {
        kind: 'books.fills.list',
      }),
    );
    ready.world.writeSecret(ready.secret, 0o640);
    results.push(await callCapabilities((await connect(ready.config)).client));
    results.push(await callQuery((await connect(ready.config)).client, { kind: 'action.list' }));
    ready.world.writeSecret(ready.secret);
    const proposing = proposingServer(
      actionDto({
        state: 'awaiting_approval',
        coverage: { kind: 'human_approval', standingAuthorizationId: null },
      }),
    );
    results.push(
      await callPropose(
        (await connect({ ...ready.config, connect: proposing.daemon.connect })).client,
      ),
    );

    for (const result of results) {
      const serialized = JSON.stringify(result);
      expect(serialized).not.toContain(ready.secret);
      expect(serialized).not.toContain(CREDENTIAL);
    }
  });
});

const PLAN_INPUT = {
  accountId: 'acct_1',
  baseAsset: 'VTK',
  quoteAsset: 'USD',
  side: 'buy',
  quantity: '10',
  orderType: 'limit',
  limitPrice: '1.05',
  timeInForce: 'good_til_cancelled',
  completion: { kind: 'exact', quantity: '10' },
  bindingId: 'binding_1',
  executionPosture: 'verification_fixture',
} as const;

const PLANNED = {
  kind: 'planned',
  planId: PLAN_ID,
  planDigest: PLAN_DIGEST,
  preview: {
    revision: 'exchange-preview.v2',
    instrumentId: 'VTK-USD',
    side: 'buy',
    quantity: '10',
    orderType: 'limit',
    priceBound: '1.05',
    priceBoundSetBy: 'caller',
    priceBoundQuote: null,
    priceBoundMargin: null,
    estimatedPrice: '1.03',
    feeBound: '0.25',
    worstCaseNotional: '10.75',
    completion: { kind: 'exact', quantity: '10' },
    validUntil: '2026-10-07T17:00:00.000Z',
    executionPosture: 'verification_fixture',
    bindingId: 'binding_1',
    quoteObservedAt: '2026-10-07T16:44:30.000Z',
    feeAsset: 'USD',
    feeRate: null,
    readiness: [{ control: { kind: 'requested_execution_posture' }, result: 'pass' }],
    warnings: [],
    providerEstimates: null,
    display: { requestedQuoteNotional: null },
  },
  validUntil: '2026-10-07T17:00:00.000Z',
  policyExpectation: {
    revision: 1,
    decision: 'approval_required',
    ruleName: null,
    control: 'default_decision',
  },
  readiness: [
    { control: { kind: 'requested_execution_posture' }, result: 'pass' },
    { control: { kind: 'standing_authorization' }, result: 'informative' },
    { control: { kind: 'default_decision' }, result: 'informative' },
  ],
} as const;

const invokedOperation = (
  operationId: string,
  response: (
    request: Extract<ClientProtocolRequest, { kind: 'invoke' }>,
  ) => ClientProtocolTransportResponse,
) =>
  queryServer((request) =>
    request.kind === 'invoke' && request.invocation.operation.operationId === operationId
      ? response(request)
      : undefined,
  );

const invocationsOf = (requests: readonly ClientProtocolRequest[]) =>
  requests.flatMap((request) => (request.kind === 'invoke' ? [request.invocation] : []));

const callPlan = (client: Client, input: Record<string, unknown> = PLAN_INPUT) =>
  client.callTool({ name: 'stendar_exchange_plan', arguments: input });

const OFFER_ACCEPT_INPUT = { offerId: `cao_${'1'.repeat(32)}`, termsDigest: 'f'.repeat(64) };
const OFFER_ACCEPTED = {
  kind: 'accepted',
  offerId: OFFER_ACCEPT_INPUT.offerId,
  associationId: `cra_${'2'.repeat(32)}`,
  expiresAt: '2027-01-31T17:00:00.000Z',
} as const;

describe('stendar_owner_association_accept', () => {
  it("accepts the owner's offer with the agent's offer ID and terms digest under the contract the runtime described, with no key, and returns the association", async () => {
    const ready = invokedOperation('identity.owner.association.offer.accept', () =>
      normalized(OFFER_ACCEPTED),
    );
    const { client } = await connect(ready.config);

    const result = await client.callTool({
      name: 'stendar_owner_association_accept',
      arguments: OFFER_ACCEPT_INPUT,
    });

    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toEqual({
      tool: 'stendar_owner_association_accept',
      operation: 'identity.owner.association.offer.accept',
      outcome: 'succeeded',
      result: OFFER_ACCEPTED,
      next: null,
    });
    const invocations = invocationsOf(ready.daemon.requests);
    expect(invocations).toHaveLength(1);
    expect(invocations[0]).toMatchObject({
      operation: reference('identity.owner.association.offer.accept', 'a'),
      input: OFFER_ACCEPT_INPUT,
    });
    expect(invocations[0]?.idempotencyKey).toBeUndefined();
  });

  it.each([
    ['a final refusal', { kind: 'rejected', reason: 'credential-associated', retryable: false }],
    [
      'a terms digest that differs',
      { kind: 'rejected', reason: 'terms-digest-mismatch', retryable: false },
    ],
    ['uncertain trusted time', { kind: 'rejected', reason: 'clock-uncertain', retryable: true }],
  ] as const)(
    'reports %s as refused, with whether repeating the same call can succeed, and records nothing else',
    async (_case, refusal) => {
      const ready = invokedOperation('identity.owner.association.offer.accept', () =>
        normalized(refusal),
      );
      const { client } = await connect(ready.config);

      const result = await client.callTool({
        name: 'stendar_owner_association_accept',
        arguments: OFFER_ACCEPT_INPUT,
      });

      expect(result.structuredContent).toEqual({
        tool: 'stendar_owner_association_accept',
        operation: 'identity.owner.association.offer.accept',
        outcome: 'refused',
        result: refusal,
        next: null,
      });
      expect(invocationsOf(ready.daemon.requests)).toHaveLength(1);
    },
  );

  it('reports a lost answer as retryable, matching the guidance to repeat the same call, and never retries itself', async () => {
    const ready = invokedOperation('identity.owner.association.offer.accept', () => {
      throw lostAfterWrite();
    });
    const { client } = await connect(ready.config);

    const result = await client.callTool({
      name: 'stendar_owner_association_accept',
      arguments: OFFER_ACCEPT_INPUT,
    });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({
      tool: 'stendar_owner_association_accept',
      operation: 'identity.owner.association.offer.accept',
      outcome: 'lost',
      error: {
        code: 'response_lost',
        retryable: true,
        requestId: sentRequestId(ready.daemon.requests),
      },
      next: null,
    });
    const listed = await client.listTools();
    const description = listed.tools.find(
      (tool) => tool.name === 'stendar_owner_association_accept',
    )?.description;
    expect(description).toContain('after a lost response, which is retryable, repeat it unchanged');
    expect(description).toContain(
      'clock-uncertain is the one retryable refusal: it changed nothing and the offer still waits.',
    );
  });
});

describe('stendar_exchange_plan', () => {
  it('plans with the agent input under the exact contract the runtime described and returns the planned result as a successful envelope', async () => {
    const ready = invokedOperation('exchange.plan', () => normalized(PLANNED));
    const { client } = await connect(ready.config);

    const result = await callPlan(client);

    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toEqual({
      tool: 'stendar_exchange_plan',
      operation: 'exchange.plan',
      outcome: 'succeeded',
      result: PLANNED,
      next: null,
    });
    const invocations = invocationsOf(ready.daemon.requests);
    expect(invocations).toHaveLength(1);
    expect(invocations[0]).toMatchObject({
      operation: reference('exchange.plan', 'a'),
      input: PLAN_INPUT,
      requestId: matching.stringMatching(/^[A-Za-z0-9][A-Za-z0-9._:@-]*$/u),
    });
    expect(invocations[0]?.idempotencyKey).toBeUndefined();
  });

  it('writes the plan handle, digest, validity, preview terms, policy expectation, and readiness results into compact text without nested records', async () => {
    const ready = invokedOperation('exchange.plan', () => normalized(PLANNED));
    const { client } = await connect(ready.config);

    const text = textOf(await callPlan(client));

    const {
      completion: _completion,
      readiness: _previewReadiness,
      warnings: _warnings,
      display: _display,
      ...previewScalars
    } = PLANNED.preview;
    expect(JSON.parse(text)).toEqual({
      tool: 'stendar_exchange_plan',
      operation: 'exchange.plan',
      outcome: 'succeeded',
      result: {
        ...PLANNED,
        preview: previewScalars,
        readiness: PLANNED.readiness.map(({ result }) => ({ result })),
      },
      next: null,
    });
    expect(text).toBe(JSON.stringify(JSON.parse(text)));
  });

  it('writes into compact text that Stendar set the worst price, with the quote and the margin it used', async () => {
    const stendarSet = {
      ...PLANNED,
      preview: {
        ...PLANNED.preview,
        orderType: 'market',
        priceBound: '1.0403',
        priceBoundSetBy: 'stendar',
        priceBoundQuote: '1.03',
        priceBoundMargin: '0.01',
      },
    };
    const ready = invokedOperation('exchange.plan', () => normalized(stendarSet));
    const { client } = await connect(ready.config);

    const { limitPrice: _limitPrice, ...market } = PLAN_INPUT;
    const text = textOf(await callPlan(client, { ...market, orderType: 'market' }));

    expect(JSON.parse(text)).toMatchObject({
      result: {
        preview: {
          priceBound: '1.0403',
          priceBoundSetBy: 'stendar',
          priceBoundQuote: '1.03',
          priceBoundMargin: '0.01',
        },
      },
    });
  });
});

const IDEMPOTENCY_KEY = 'propose-key-01';

const acceptedProposal = (action: ReturnType<typeof actionDto>, replayed: boolean) => ({
  kind: 'accepted',
  record: {
    revision: 'durable-record-reference.v1',
    kind: 'durable-record-reference',
    recordType: 'action',
    recordId: action.id,
  },
  version: { revision: 'record-version.v1', kind: 'record-version', value: action.version },
  action,
  replayed,
});

const PROPOSE_INPUT = { idempotencyKey: IDEMPOTENCY_KEY, planId: PLAN_ID, planDigest: PLAN_DIGEST };

const callPropose = (client: Client, input: Record<string, unknown> = PROPOSE_INPUT) =>
  client.callTool({ name: 'stendar_plan_propose', arguments: input });

const proposingServer = (action: ReturnType<typeof actionDto> = actionDto()) => {
  const seenKeys = new Set<unknown>();
  return invokedOperation('action.propose', (request) => {
    if (
      request.invocation.idempotencyKey === undefined ||
      request.invocation.requestId === undefined
    ) {
      return ok({
        revision: 'invocation-rejected.v1',
        kind: 'invocation-rejected',
        code: 'INPUT_INVALID',
        retryable: false,
        fieldIssues: [],
        nextActions: [],
        trace,
      });
    }
    const replayed = seenKeys.has(request.invocation.idempotencyKey);
    seenKeys.add(request.invocation.idempotencyKey);
    return normalized(acceptedProposal(action, replayed));
  });
};

describe('stendar_plan_propose', () => {
  it('sends one fresh request ID per call as both callerRequestId and the envelope requestId and copies the agent idempotencyKey into the envelope', async () => {
    const ready = proposingServer();
    const { client } = await connect(ready.config);

    await callPropose(client);
    await callPropose(client);

    const invocations = invocationsOf(ready.daemon.requests);
    expect(invocations).toHaveLength(2);
    for (const invocation of invocations) {
      expect(invocation.operation).toEqual(reference('action.propose', 'a'));
      expect(invocation.idempotencyKey).toBe(IDEMPOTENCY_KEY);
      expect(invocation.requestId).toMatch(/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u);
      expect(invocation.input).toEqual({ ...PROPOSE_INPUT, callerRequestId: invocation.requestId });
    }
    expect(invocations[0]?.requestId).not.toBe(invocations[1]?.requestId);
  });

  it('refuses an agent input that carries callerRequestId without reaching the runtime', async () => {
    const ready = proposingServer();
    const { client } = await connect(ready.config);

    const result = await callPropose(client, {
      ...PROPOSE_INPUT,
      callerRequestId: 'chosen-by-agent',
    });

    expect(result.isError).toBe(true);
    expect(invocationsOf(ready.daemon.requests)).toEqual([]);
  });
});

describe('stendar_plan_propose decision guidance', () => {
  it('names the exact decide command and the messaging channel sentence for an action awaiting approval with no pending reason and calls no decision operation', async () => {
    const awaiting = actionDto({
      state: 'awaiting_approval',
      coverage: { kind: 'human_approval', standingAuthorizationId: null },
    });
    const ready = proposingServer(awaiting);
    const { client } = await connect(ready.config);

    const result = await callPropose(client);

    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toEqual({
      tool: 'stendar_plan_propose',
      operation: 'action.propose',
      outcome: 'succeeded',
      result: acceptedProposal(awaiting, false),
      next: {
        kind: 'human-step',
        command: `stendar proposals decide ${ACTION_ID}`,
        guidance: `A human decides with \`stendar proposals decide ${ACTION_ID}\`, or in a messaging channel if one offers this decision.`,
      },
    });
    expect(ready.daemon.requests.map((request) => request.kind)).not.toContain('ceremony');
    expect(
      invocationsOf(ready.daemon.requests).map((invocation) => invocation.operation.operationId),
    ).toEqual(['action.propose']);
  });

  it.each(['approval_destination_unavailable', 'approval_route_conflict'])(
    'names the retry-routing command after a human sets a route for an action awaiting approval with %s',
    async (pendingReason) => {
      const ready = proposingServer(
        actionDto({
          state: 'awaiting_approval',
          pendingReason,
          coverage: { kind: 'human_approval', standingAuthorizationId: null },
        }),
      );
      const { client } = await connect(ready.config);

      const result = await callPropose(client);

      expect(result.structuredContent).toMatchObject({
        outcome: 'succeeded',
        next: {
          kind: 'human-step',
          command: `stendar proposals retry-routing ${ACTION_ID}`,
          guidance: `A human sets a route, then runs \`stendar proposals retry-routing ${ACTION_ID}\`.`,
        },
      });
    },
  );

  it.each([null, 'approval_destination_unavailable', 'approval_route_conflict'])(
    'names no step for a proposal that a stop holds, with the pending reason %s, however often it is proposed',
    async (pendingReason) => {
      const held = heldAction({ pendingReason });
      const { client } = await connect(proposingServer(held).config);

      for (const replayed of [false, true]) {
        expect((await callPropose(client)).structuredContent).toEqual({
          tool: 'stendar_plan_propose',
          operation: 'action.propose',
          outcome: 'succeeded',
          result: acceptedProposal(held, replayed),
          next: null,
        });
      }
    },
  );

  it('names no step for a proposal when Stendar cannot tell whether a stop holds it', async () => {
    const unknown = heldAction({
      blocker: { code: 'EMERGENCY_STOP_UNKNOWN', message: 'cannot tell', details: {} },
    });
    const { client } = await connect(proposingServer(unknown).config);

    expect((await callPropose(client)).structuredContent).toMatchObject({
      outcome: 'succeeded',
      next: null,
    });
  });

  it.each([
    ['scheduled', actionDto()],
    [
      'succeeded under a standing authorization',
      actionDto({
        state: 'succeeded',
        coverage: {
          kind: 'standing_authorization',
          standingAuthorizationId: `sta_${'3'.repeat(32)}`,
        },
        objectiveMet: true,
      }),
    ],
    [
      'denied by policy',
      actionDto({
        state: 'denied',
        terminalCause: 'policy_denied',
        coverage: { kind: 'pending_selection', standingAuthorizationId: null },
      }),
    ],
  ])('returns a %s action as a successful result with no next step', async (_case, action) => {
    const ready = proposingServer(action);
    const { client } = await connect(ready.config);

    const result = await callPropose(client);

    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toEqual({
      tool: 'stendar_plan_propose',
      operation: 'action.propose',
      outcome: 'succeeded',
      result: acceptedProposal(action, false),
      next: null,
    });
  });

  it('writes the action state, handles, versions, pending reason, replay flag, and next step into compact text without nested records', async () => {
    const awaiting = actionDto({
      state: 'awaiting_approval',
      coverage: { kind: 'human_approval', standingAuthorizationId: null },
    });
    const ready = proposingServer(awaiting);
    const { client } = await connect(ready.config);

    const text = textOf(await callPropose(client));

    expect(JSON.parse(text)).toEqual({
      tool: 'stendar_plan_propose',
      operation: 'action.propose',
      outcome: 'succeeded',
      result: {
        kind: 'accepted',
        record: {
          revision: 'durable-record-reference.v1',
          kind: 'durable-record-reference',
          recordType: 'action',
          recordId: ACTION_ID,
        },
        version: { revision: 'record-version.v1', kind: 'record-version', value: 1 },
        action: {
          id: ACTION_ID,
          version: 1,
          planId: PLAN_ID,
          planDigest: PLAN_DIGEST,
          state: 'awaiting_approval',
          terminalCause: null,
          pendingReason: null,
          financialResult: null,
          objectiveMet: null,
          blocker: null,
        },
        replayed: false,
      },
      next: {
        kind: 'human-step',
        command: `stendar proposals decide ${ACTION_ID}`,
        guidance: `A human decides with \`stendar proposals decide ${ACTION_ID}\`, or in a messaging channel if one offers this decision.`,
      },
    });
  });
});

const CARD_MATERIAL = {
  revision: 'decision-material.v1',
  effectType: 'exchange_order',
  title: 'Buy 10 VTK',
  lines: [
    { label: 'Account', value: 'acct_1', disclosureClass: 'identifier' },
    { label: 'Amount', value: '10 VTK at 1.50 USD', disclosureClass: 'terms' },
  ],
  consequences: 'Debits up to 15.00 USD from the venue account.',
  feeExplanation: 'The venue fee applies.',
  expiresAt: '2026-10-26T07:00:00.000Z',
} as const;

const CARD_MATERIAL_DIGEST = canonicalJsonSha256(CARD_MATERIAL);

const awaitingCardAction = actionDto({
  state: 'awaiting_approval',
  coverage: { kind: 'human_approval', standingAuthorizationId: null },
});

const cardAction = (state: string, version = 1) => ({ actionId: ACTION_ID, version, state });

const DECIDE_STEP = {
  kind: 'human-step',
  command: `stendar proposals decide ${ACTION_ID}`,
  guidance: `A human decides with \`stendar proposals decide ${ACTION_ID}\`, or in a messaging channel if one offers this decision.`,
} as const;

const cardServer = (
  options: {
    readonly approve?: 'offered' | 'above_cap';
    readonly answered?: unknown;
    readonly answerResponse?: () => ClientProtocolTransportResponse;
    readonly unanswered?: (request: ClientProtocolRequest, earlier: readonly string[]) => boolean;
    readonly proposed?: ReturnType<typeof actionDto>;
    readonly read?: unknown;
    readonly now?: unknown;
  } = {},
) => {
  const earlier: string[] = [];
  return queryServer((request) => {
    if (options.unanswered?.(request, earlier) === true) throw lostAfterWrite();
    if (request.kind !== 'invoke') return undefined;
    earlier.push(request.invocation.operation.operationId);
    switch (request.invocation.operation.operationId) {
      case 'action.propose':
        return normalized(acceptedProposal(options.proposed ?? awaitingCardAction, false));
      case 'action.read':
        return normalized(options.now ?? { kind: 'visible', action: awaitingCardAction });
      case 'authority.proposal-card.read':
        if (options.read !== undefined) return normalized(options.read);
        return normalized({
          kind: 'asking',
          action: cardAction('awaiting_approval'),
          card: {
            assignmentVersion: 2,
            planDigest: PLAN_DIGEST,
            materialDigest: CARD_MATERIAL_DIGEST,
            material: CARD_MATERIAL,
            approve: options.approve ?? 'offered',
          },
        });
      case 'authority.proposal-card.answer': {
        const answer = z.object({ answer: z.string() }).loose().parse(request.invocation.input);
        if (options.answerResponse !== undefined) return options.answerResponse();
        return normalized(
          options.answered ?? {
            kind: 'decided',
            outcome: answer.answer === 'approve' ? 'approved_once' : 'rejected',
            action: cardAction(answer.answer === 'approve' ? 'scheduled' : 'denied', 2),
          },
        );
      }
      default:
        return undefined;
    }
  });
};

type CardReply = {
  readonly action: 'accept' | 'decline' | 'cancel';
  readonly content?: Readonly<Record<string, string>>;
};

const APPROVES = { action: 'accept', content: { decision: 'approve' } } as const;

const appExtension = () => ({
  'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] },
});

const connectCardClient = async (
  config: MCPServerConfig,
  reply: CardReply,
  era: typeof MODERN | typeof LEGACY = MODERN,
  surfaces: { readonly forms: boolean; readonly apps: boolean } = { forms: true, apps: false },
) => {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const handle = connectStdio(() => createMCPServer(config), serverTransport);
  const client = new Client(
    { name: 'card-app', version: '3.1.0' },
    {
      ...era,
      capabilities: {
        ...(surfaces.forms ? { elicitation: { form: {} } } : {}),
        ...(surfaces.apps ? { extensions: appExtension() } : {}),
      },
    },
  );
  const asked: unknown[] = [];
  if (surfaces.forms) {
    client.setRequestHandler('elicitation/create', async (request) => {
      asked.push(request.params);
      return reply;
    });
  }
  await client.connect(clientTransport);
  sessions.push({
    close: async () => {
      await client.close();
      await handle.close();
    },
  });
  return { client, asked };
};

const operationIdsOf = (requests: readonly ClientProtocolRequest[]) =>
  invocationsOf(requests).map((invocation) => invocation.operation.operationId);

describe('stendar_plan_propose approval card', () => {
  it.each([
    ['2026-07-28', MODERN],
    ['2025-06-18', LEGACY],
  ] as const)(
    "asks the human on a card in the app on %s and relays the approval bound to the card's terms and the app",
    async (_era, era) => {
      const ready = cardServer();
      const { client, asked } = await connectCardClient(
        ready.config,
        { action: 'accept', content: { decision: 'approve' } },
        era,
      );

      const result = await callPropose(client);

      expect(asked).toHaveLength(1);
      const message = z.object({ message: z.string() }).loose().parse(asked[0]).message;
      for (const text of [
        'Buy 10 VTK',
        'Account: acct_1',
        'Amount: 10 VTK at 1.50 USD',
        'Debits up to 15.00 USD from the venue account.',
        'The venue fee applies.',
        '2026-10-26T07:00:00.000Z',
      ]) {
        expect(message).toContain(text);
      }
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toEqual({
        tool: 'stendar_plan_propose',
        operation: 'action.propose',
        outcome: 'succeeded',
        result: acceptedProposal(awaitingCardAction, false),
        next: null,
        card: {
          kind: 'decided',
          outcome: 'approved_once',
          action: cardAction('scheduled', 2),
        },
      });
      expect(operationIdsOf(ready.daemon.requests)).toEqual([
        'action.propose',
        'authority.proposal-card.read',
        'authority.proposal-card.answer',
      ]);
      expect(invocationsOf(ready.daemon.requests)[2]?.input).toEqual({
        actionId: ACTION_ID,
        planDigest: PLAN_DIGEST,
        materialDigest: CARD_MATERIAL_DIGEST,
        assignmentVersion: 2,
        answer: 'approve',
        host: { name: 'card-app', version: '3.1.0' },
      });
    },
  );

  it.each([['a Reject choice', { action: 'accept', content: { decision: 'reject' } }]] as const)(
    'relays %s as a rejection',
    async (_case, reply) => {
      const ready = cardServer();
      const { client } = await connectCardClient(ready.config, reply);

      const result = await callPropose(client);

      expect(result.structuredContent).toMatchObject({
        outcome: 'succeeded',
        next: null,
        card: { kind: 'decided', outcome: 'rejected', action: cardAction('denied', 2) },
      });
      expect(invocationsOf(ready.daemon.requests)[2]?.input).toMatchObject({ answer: 'reject' });
    },
  );

  it.each([
    ['a dismissed card', { action: 'cancel' }],
    ['a declined card', { action: 'decline' }],
    ['an answer outside the card choices', { action: 'accept', content: { decision: 'maybe' } }],
  ] as const)(
    'relays nothing for %s and names where the human decides instead',
    async (_case, reply) => {
      const ready = cardServer();
      const { client } = await connectCardClient(ready.config, reply);

      const result = await callPropose(client);

      expect(result.structuredContent).toMatchObject({
        outcome: 'succeeded',
        next: DECIDE_STEP,
        card: { kind: 'not_decided', reason: 'dismissed' },
      });
      expect(operationIdsOf(ready.daemon.requests)).not.toContain('authority.proposal-card.answer');
    },
  );

  describe.each([
    ['dismissed', { action: 'cancel' }, {}],
    ['unknown', APPROVES, { answered: { kind: 'unknown' } }],
    ['stale', APPROVES, { answered: { kind: 'stale', action: cardAction('awaiting_approval') } }],
    ['above_cap', APPROVES, { approve: 'above_cap' }],
  ] as const)('after a card answer of %s', (reason, reply, options) => {
    it.each([
      ['still waits', awaitingCardAction, reason, DECIDE_STEP],
      ['is held by a stop', heldAction(), 'emergency_stop', null],
      [
        'may be held by a stop that cannot be read',
        heldAction({
          blocker: { code: 'EMERGENCY_STOP_UNKNOWN', message: 'unknown', details: {} },
        }),
        reason,
        null,
      ],
      ['ended', actionDto({ state: 'cancelled', terminalCause: 'approval_expired' }), reason, null],
      ['cannot be read', null, reason, null],
    ] as const)(
      'takes the reason and the next step from the action when it %s',
      async (_case, action, expected, next) => {
        const ready = cardServer({
          ...options,
          now: action === null ? { kind: 'unknown' } : { kind: 'visible', action },
        });
        const { client } = await connectCardClient(ready.config, reply);

        const result = await callPropose(client);

        expect(result.structuredContent).toMatchObject({
          next,
          card: { kind: 'not_decided', reason: expected },
        });
      },
    );
  });

  it('names where the human decides when the runtime finds the card stale', async () => {
    const ready = cardServer({
      answered: { kind: 'stale', action: cardAction('awaiting_approval') },
    });
    const { client } = await connectCardClient(ready.config, {
      action: 'accept',
      content: { decision: 'approve' },
    });

    const result = await callPropose(client);

    expect(result.structuredContent).toMatchObject({
      next: DECIDE_STEP,
      card: { kind: 'not_decided', reason: 'stale' },
    });
  });

  it('offers only Reject on the card for a trade above the card approval cap and relays the rejection', async () => {
    const ready = cardServer({ approve: 'above_cap' });
    const { client, asked } = await connectCardClient(ready.config, {
      action: 'accept',
      content: { decision: 'reject' },
    });

    const result = await callPropose(client);

    const params = z
      .object({
        message: z.string(),
        requestedSchema: z.object({
          properties: z.object({ decision: z.looseObject({ enum: z.array(z.string()) }) }),
        }),
      })
      .loose()
      .parse(asked[0]);
    expect(params.requestedSchema.properties.decision.enum).toEqual(['reject']);
    expect(params.message).toContain(`stendar proposals decide ${ACTION_ID}`);
    expect(result.structuredContent).toMatchObject({
      next: null,
      card: { kind: 'decided', outcome: 'rejected' },
    });
  });

  it('asks on no card and sends nobody to decide a proposal that a stop holds', async () => {
    const ready = cardServer({ proposed: heldAction() });
    const { client, asked } = await connectCardClient(ready.config, {
      action: 'accept',
      content: { decision: 'approve' },
    });

    const result = await callPropose(client);

    expect(result.structuredContent).toMatchObject({ outcome: 'succeeded', next: null });
    expect(asked).toEqual([]);
    expect(operationIdsOf(ready.daemon.requests)).toEqual(['action.propose']);
  });

  it('sends nobody to decide a proposal that a stop takes before its card is read', async () => {
    const ready = cardServer({
      read: { kind: 'not_asking', action: cardAction('awaiting_approval') },
    });
    const { client, asked } = await connectCardClient(ready.config, {
      action: 'accept',
      content: { decision: 'approve' },
    });

    const result = await callPropose(client);

    expect(result.structuredContent).toMatchObject({ outcome: 'succeeded', next: null });
    expect(asked).toEqual([]);
  });

  it.each(['emergency_stop', 'not_asking'] as const)(
    'sends nobody to decide an action whose card answer is %s, on the form and in the app',
    async (kind) => {
      const answered = { kind, action: cardAction('awaiting_approval') };
      const now = {
        kind: 'visible',
        action:
          kind === 'emergency_stop'
            ? heldAction()
            : actionDto({ state: 'cancelled', terminalCause: 'approval_expired' }),
      };
      const form = await connectCardClient(cardServer({ answered, now }).config, {
        action: 'accept',
        content: { decision: 'approve' },
      });
      const app = await connectCardClient(
        cardServer({ answered, now }).config,
        { action: 'cancel' },
        MODERN,
        APPS_ONLY,
      );
      const card = appCardOf(await callPropose(app.client));

      for (const result of [
        await callPropose(form.client),
        await answerAppCard(app.client, card, 'approve'),
      ]) {
        expect(result.structuredContent).toMatchObject({
          next: null,
          card: { kind: 'not_decided', reason: kind },
        });
      }
    },
  );

  it('relays nothing when the app returns Approve on a card above the cap', async () => {
    const ready = cardServer({ approve: 'above_cap' });
    const { client } = await connectCardClient(ready.config, {
      action: 'accept',
      content: { decision: 'approve' },
    });

    const result = await callPropose(client);

    expect(result.structuredContent).toMatchObject({
      next: DECIDE_STEP,
      card: { kind: 'not_decided', reason: 'above_cap' },
    });
    expect(operationIdsOf(ready.daemon.requests)).not.toContain('authority.proposal-card.answer');
  });

  it('reports an unknown outcome, not an undecided card, when the answer is lost after it was sent', async () => {
    const ready = cardServer({
      answerResponse: () => {
        throw lostAfterWrite();
      },
    });
    const { client } = await connectCardClient(ready.config, {
      action: 'accept',
      content: { decision: 'approve' },
    });

    const result = await callPropose(client);

    expect(result.structuredContent).toMatchObject({
      next: DECIDE_STEP,
      card: { kind: 'outcome_unknown' },
    });
    expect(operationIdsOf(ready.daemon.requests)).toContain('authority.proposal-card.answer');
  });

  it('reports a card answer as not sent, not an unknown outcome, when the lookup of its operation loses its answer before the answer is sent', async () => {
    const ready = cardServer({
      unanswered: (request) =>
        request.kind === 'describe' && request.operationId === 'authority.proposal-card.answer',
    });
    const { client } = await connectCardClient(ready.config, {
      action: 'accept',
      content: { decision: 'approve' },
    });

    const result = await callPropose(client);

    expect(result.structuredContent).toMatchObject({
      next: DECIDE_STEP,
      card: { kind: 'not_decided', reason: 'not_sent' },
    });
    expect(operationIdsOf(ready.daemon.requests)).not.toContain('authority.proposal-card.answer');
  });

  it('returns the recorded proposal with its decide step, never a failure, when the runtime stops answering after the proposal and before the card is read', async () => {
    const ready = cardServer({
      unanswered: (_request, earlier) => earlier.includes('action.propose'),
    });
    const { client } = await connectCardClient(ready.config, {
      action: 'accept',
      content: { decision: 'approve' },
    });

    const result = await callPropose(client);

    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      outcome: 'succeeded',
      result: { kind: 'accepted', action: { id: ACTION_ID } },
      next: DECIDE_STEP,
    });
    expect(operationIdsOf(ready.daemon.requests)).not.toContain('authority.proposal-card.read');
  });

  it('reports a card answer the runtime refused before its handler as not sent', async () => {
    const ready = cardServer({
      answerResponse: () =>
        ok({
          revision: 'invocation-rejected.v1',
          kind: 'invocation-rejected',
          code: 'MISSING_SCOPE',
          retryable: false,
          fieldIssues: [],
          nextActions: [],
          trace,
        }),
    });
    const { client } = await connectCardClient(ready.config, {
      action: 'accept',
      content: { decision: 'approve' },
    });

    const result = await callPropose(client);

    expect(result.structuredContent).toMatchObject({
      next: DECIDE_STEP,
      card: { kind: 'not_decided', reason: 'not_sent' },
    });
  });

  it('proposes again and asks on a fresh card when the call returns a card state this server did not issue', async () => {
    const ready = cardServer();
    const { client, asked } = await connectCardClient(ready.config, {
      action: 'accept',
      content: { decision: 'approve' },
    });

    const echoed = {
      name: 'stendar_plan_propose',
      arguments: PROPOSE_INPUT,
      requestState: 'a-card-state-this-server-did-not-issue',
    };
    const result = await client.callTool(echoed);

    expect(result.isError).not.toBe(true);
    expect(asked).toHaveLength(1);
    expect(result.structuredContent).toMatchObject({
      outcome: 'succeeded',
      card: { kind: 'decided', outcome: 'approved_once' },
    });
    expect(operationIdsOf(ready.daemon.requests)).toEqual([
      'action.propose',
      'authority.proposal-card.read',
      'authority.proposal-card.answer',
    ]);
  });

  it('shows no card for an action that runs at once', async () => {
    const ready = proposingServer();
    const { client, asked } = await connectCardClient(ready.config, {
      action: 'accept',
      content: { decision: 'approve' },
    });

    await callPropose(client);

    expect(asked).toEqual([]);
    expect(operationIdsOf(ready.daemon.requests)).toEqual(['action.propose']);
  });
});

const APPS_ONLY = { forms: false, apps: true } as const;

const AppCardSchema = z
  .object({
    _meta: z.object({
      'stendar/approval-card': z
        .object({
          token: z.string(),
          actionId: z.string(),
          planDigest: z.string(),
          materialDigest: z.string(),
          choices: z.array(z.object({ answer: z.string(), title: z.string() })),
        })
        .loose(),
    }),
  })
  .loose();

const appCardOf = (result: unknown) => AppCardSchema.parse(result)._meta['stendar/approval-card'];

const answerAppCard = (
  client: Client,
  card: ReturnType<typeof appCardOf>,
  decision: string,
  overrides: Record<string, unknown> = {},
) =>
  client.callTool({
    name: 'stendar_approval_card_answer',
    arguments: {
      card: card.token,
      actionId: card.actionId,
      planDigest: card.planDigest,
      materialDigest: card.materialDigest,
      decision,
      ...overrides,
    },
  });

const NOT_SHOWN = {
  tool: 'stendar_approval_card_answer',
  operation: 'authority.proposal-card.answer',
  outcome: 'succeeded',
  card: { kind: 'not_decided', reason: 'not_shown' },
  next: null,
} as const;

class PageNode {
  className = '';
  textContent = '';
  type = '';
  disabled = false;
  children: PageNode[] = [];
  private readonly clicks: (() => void)[] = [];
  readonly tag: string;

  constructor(tag: string) {
    this.tag = tag;
  }

  append(...nodes: PageNode[]) {
    this.children.push(...nodes);
  }

  replaceChildren(...nodes: PageNode[]) {
    this.children = [...nodes];
  }

  addEventListener(_type: string, listener: () => void) {
    this.clicks.push(listener);
  }

  click() {
    if (this.disabled) return;
    for (const listener of this.clicks) listener();
  }

  text(): string {
    return [this.textContent, ...this.children.map((child) => child.text())].join(' ').trim();
  }

  find(predicate: (node: PageNode) => boolean): PageNode[] {
    return [
      ...(predicate(this) ? [this] : []),
      ...this.children.flatMap((child) => child.find(predicate)),
    ];
  }
}

type PageEvent = { readonly source: unknown; readonly data: unknown };

const PageMessageSchema = z.looseObject({
  id: z.number().optional(),
  method: z.string().optional(),
  params: z.unknown(),
});

const ToolCallParamsSchema = z.object({
  name: z.string(),
  arguments: z.record(z.string(), z.unknown()),
});

const openCardPage = (client: Client, toolResult: unknown) => {
  const script = /<script>([\s\S]*)<\/script>/.exec(APP_CARD_HTML)?.[1];
  if (script === undefined) throw new Error('expected the card page script');
  const root = new PageNode('main');
  const listeners: ((event: PageEvent) => void)[] = [];
  const posted: string[] = [];
  const deliver = (data: unknown) => {
    for (const listener of listeners) listener({ source: parent, data });
  };
  const parent = {
    postMessage: (raw: unknown) => {
      const message = PageMessageSchema.parse(raw);
      posted.push(message.method ?? 'response');
      const reply = (result: unknown) => deliver({ jsonrpc: '2.0', id: message.id, result });
      if (message.method === 'ui/initialize') reply({ protocolVersion: '2026-01-26' });
      if (message.method === 'ui/notifications/initialized') {
        deliver({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: toolResult });
      }
      if (message.method === 'tools/call') {
        void client.callTool(ToolCallParamsSchema.parse(message.params)).then(reply);
      }
    },
  };
  const window = {
    parent,
    addEventListener: (_type: string, listener: (event: PageEvent) => void) => {
      listeners.push(listener);
    },
  };
  const document = {
    getElementById: () => root,
    createElement: (tag: string) => new PageNode(tag),
    documentElement: { scrollWidth: 320, scrollHeight: 480 },
  };
  runInNewContext(script, { window, document });
  const button = (answer: string) => {
    const [found] = root.find((node) => node.tag === 'button' && node.className === answer);
    if (found === undefined) throw new Error(`expected a ${answer} button`);
    return found;
  };
  const statusText = () =>
    root
      .find((node) => node.className.startsWith('status'))
      .map((node) => node.textContent)
      .join(' ');
  return { root, posted, button, statusText };
};

describe('stendar_plan_propose approval card app', () => {
  it.each([
    ['2026-07-28', MODERN],
    ['2025-06-18', LEGACY],
  ] as const)(
    "shows the card's terms in the app on %s without putting the card token in the model's text",
    async (_era, era) => {
      const ready = cardServer();
      const { client, asked } = await connectCardClient(
        ready.config,
        { action: 'cancel' },
        era,
        APPS_ONLY,
      );

      const result = await callPropose(client);

      expect(asked).toEqual([]);
      const card = appCardOf(result);
      expect(card).toEqual({
        token: matching.any(String),
        actionId: ACTION_ID,
        planDigest: PLAN_DIGEST,
        materialDigest: CARD_MATERIAL_DIGEST,
        choices: [
          { answer: 'approve', title: 'Approve' },
          { answer: 'reject', title: 'Reject' },
        ],
        heading: 'Stendar asks you to approve',
        title: 'Buy 10 VTK',
        lines: [
          { label: 'Account', value: 'acct_1' },
          { label: 'Amount', value: '10 VTK at 1.50 USD' },
        ],
        consequences: 'Debits up to 15.00 USD from the venue account.',
        feeExplanation: 'The venue fee applies.',
        expiry: 'This request expires at 2026-10-26T07:00:00.000Z.',
        notice:
          'Approve lets Stendar run this action once. Reject denies it. Only you should answer.',
        outcomes: {
          approved_once: 'Approved. Stendar runs this action once.',
          rejected: 'Rejected. Stendar will not run this action.',
          outcome_unknown: `Stendar could not confirm your answer, so it may have been recorded. Run \`stendar actions show ${ACTION_ID}\` to see whether it decided the action.`,
          above_cap: `This trade is above your card approval cap. To approve it, run \`stendar proposals decide ${ACTION_ID}\` or use your messaging channel.`,
          emergency_stop:
            'An emergency stop holds this action, so it cannot start. After a resume, ask for a new proposal.',
          not_asking: `This action no longer waits for a decision. Run \`stendar actions show ${ACTION_ID}\` to see where it stands.`,
          retry:
            'Your answer did not reach Stendar, and nothing was decided. You can answer again.',
          not_decided: `Nothing was decided. Decide with \`stendar proposals decide ${ACTION_ID}\` or in your messaging channel.`,
        },
      });
      expect(textOf(result)).not.toContain(card.token);
      expect(JSON.stringify(result.structuredContent)).not.toContain(card.token);
      expect(result.structuredContent).toMatchObject({
        outcome: 'succeeded',
        next: {
          kind: 'human-step',
          command: `stendar proposals decide ${ACTION_ID}`,
          guidance: matching.stringContaining('approval card shown in this app'),
        },
      });
      expect(operationIdsOf(ready.daemon.requests)).toEqual([
        'action.propose',
        'authority.proposal-card.read',
      ]);
    },
  );

  it.each([
    ['Approve', 'approve', 'approved_once', 'scheduled'],
    ['Reject', 'reject', 'rejected', 'denied'],
  ] as const)(
    "relays the app's %s bound to the card's terms and the app",
    async (_label, decision, outcome, state) => {
      const ready = cardServer();
      const { client } = await connectCardClient(
        ready.config,
        { action: 'cancel' },
        MODERN,
        APPS_ONLY,
      );
      const card = appCardOf(await callPropose(client));

      const answered = await answerAppCard(client, card, decision);

      expect(answered.isError).not.toBe(true);
      expect(answered.structuredContent).toEqual({
        tool: 'stendar_approval_card_answer',
        operation: 'authority.proposal-card.answer',
        outcome: 'succeeded',
        card: { kind: 'decided', outcome, action: cardAction(state, 2) },
        next: null,
      });
      expect(invocationsOf(ready.daemon.requests)[2]?.input).toEqual({
        actionId: ACTION_ID,
        planDigest: PLAN_DIGEST,
        materialDigest: CARD_MATERIAL_DIGEST,
        assignmentVersion: 2,
        answer: decision,
        host: { name: 'card-app', version: '3.1.0' },
      });
    },
  );

  it.each([
    ['Approve', 'approve', 'Approved. Stendar runs this action once.'],
    ['Reject', 'reject', 'Rejected. Stendar will not run this action.'],
  ] as const)(
    "relays the human's %s from the card page through the answer tool and shows the outcome",
    async (label, decision, outcome) => {
      const ready = cardServer();
      const { client } = await connectCardClient(
        ready.config,
        { action: 'cancel' },
        MODERN,
        APPS_ONLY,
      );
      const page = openCardPage(client, await callPropose(client));
      await vi.waitFor(() => expect(page.root.text()).toContain('Buy 10 VTK'));

      expect(page.root.text()).toContain('Account acct_1');
      expect(page.button(decision).textContent).toBe(label);
      page.button(decision).click();

      await vi.waitFor(() => expect(page.statusText()).toBe(outcome));
      expect(page.button('approve').disabled).toBe(true);
      expect(page.posted.slice(0, 3)).toEqual([
        'ui/initialize',
        'ui/notifications/initialized',
        'ui/notifications/size-changed',
      ]);
      expect(invocationsOf(ready.daemon.requests)[2]?.input).toMatchObject({
        actionId: ACTION_ID,
        planDigest: PLAN_DIGEST,
        materialDigest: CARD_MATERIAL_DIGEST,
        answer: decision,
      });
    },
  );

  it.each([
    [
      'emergency_stop',
      'An emergency stop holds this action, so it cannot start. After a resume, ask for a new proposal.',
    ],
    [
      'not_asking',
      `This action no longer waits for a decision. Run \`stendar actions show ${ACTION_ID}\` to see where it stands.`,
    ],
    [
      'stale',
      `Nothing was decided. Decide with \`stendar proposals decide ${ACTION_ID}\` or in your messaging channel.`,
    ],
  ] as const)('says on the card page why an answer decided nothing: %s', async (kind, text) => {
    const { client } = await connectCardClient(
      cardServer({
        answered: { kind, action: cardAction('awaiting_approval') },
      }).config,
      { action: 'cancel' },
      MODERN,
      APPS_ONLY,
    );
    const page = openCardPage(client, await callPropose(client));
    await vi.waitFor(() => expect(page.root.text()).toContain('Buy 10 VTK'));

    page.button('approve').click();

    await vi.waitFor(() => expect(page.statusText()).toBe(text));
    expect(page.button('approve').disabled).toBe(true);
  });

  it('names the stop on the card page instead of offering another answer when card approvals are off and a stop holds the action', async () => {
    const { client } = await connectCardClient(
      cardServer({ answered: { kind: 'unknown' }, now: { kind: 'visible', action: heldAction() } })
        .config,
      { action: 'cancel' },
      MODERN,
      APPS_ONLY,
    );
    const page = openCardPage(client, await callPropose(client));
    await vi.waitFor(() => expect(page.root.text()).toContain('Buy 10 VTK'));

    page.button('reject').click();

    await vi.waitFor(() =>
      expect(page.statusText()).toBe(
        'An emergency stop holds this action, so it cannot start. After a resume, ask for a new proposal.',
      ),
    );
    expect(page.button('reject').disabled).toBe(true);
  });

  it('lets the human answer again on the card page when the answer never reached the runtime', async () => {
    const ready = cardServer({
      answerResponse: () =>
        ok({
          revision: 'invocation-rejected.v1',
          kind: 'invocation-rejected',
          code: 'MISSING_SCOPE',
          retryable: false,
          fieldIssues: [],
          nextActions: [],
          trace,
        }),
    });
    const { client } = await connectCardClient(
      ready.config,
      { action: 'cancel' },
      MODERN,
      APPS_ONLY,
    );
    const page = openCardPage(client, await callPropose(client));
    await vi.waitFor(() => expect(page.root.text()).toContain('Buy 10 VTK'));

    page.button('approve').click();

    await vi.waitFor(() =>
      expect(page.statusText()).toBe(
        'Your answer did not reach Stendar, and nothing was decided. You can answer again.',
      ),
    );
    expect(page.button('approve').disabled).toBe(false);
  });

  it('shows no buttons on the card page for a result with no waiting card', async () => {
    const { client } = await connect(proposingServer().config);
    const page = openCardPage(client, await callPropose(client));

    await vi.waitFor(() =>
      expect(page.statusText()).toBe('Stendar shows no approval card for this result.'),
    );
    expect(page.root.find((node) => node.tag === 'button')).toEqual([]);
  });

  it.each([
    ['a plan digest', { planDigest: digest('e') }],
    ['a material digest', { materialDigest: digest('f') }],
    ['an action', { actionId: 'act_other' }],
    ['a card token', { card: 'forged' }],
  ] as const)(
    'decides nothing when the answer names %s other than the card shown',
    async (_case, overrides) => {
      const ready = cardServer();
      const { client } = await connectCardClient(
        ready.config,
        { action: 'cancel' },
        MODERN,
        APPS_ONLY,
      );
      const card = appCardOf(await callPropose(client));

      const answered = await answerAppCard(client, card, 'approve', overrides);

      expect(answered.structuredContent).toEqual(NOT_SHOWN);
      expect(operationIdsOf(ready.daemon.requests)).not.toContain('authority.proposal-card.answer');
    },
  );

  it('decides nothing for an answer from a connection that declared no app support', async () => {
    const ready = cardServer();
    const shown = await connectCardClient(ready.config, { action: 'cancel' }, MODERN, APPS_ONLY);
    const card = appCardOf(await callPropose(shown.client));
    const { client } = await connect(ready.config);

    const answered = await answerAppCard(client, card, 'approve');

    expect(answered.structuredContent).toEqual(NOT_SHOWN);
    expect(operationIdsOf(ready.daemon.requests)).not.toContain('authority.proposal-card.answer');
  });

  it('offers only Reject in the app above the card approval cap and relays no Approve', async () => {
    const ready = cardServer({ approve: 'above_cap' });
    const { client } = await connectCardClient(
      ready.config,
      { action: 'cancel' },
      MODERN,
      APPS_ONLY,
    );
    const card = appCardOf(await callPropose(client));

    const answered = await answerAppCard(client, card, 'approve');

    expect(card.choices).toEqual([{ answer: 'reject', title: 'Reject' }]);
    expect(answered.structuredContent).toMatchObject({
      card: { kind: 'not_decided', reason: 'above_cap' },
      next: { kind: 'human-step', command: `stendar proposals decide ${ACTION_ID}` },
    });
    expect(operationIdsOf(ready.daemon.requests)).not.toContain('authority.proposal-card.answer');
  });

  it('asks on the form, not the app, when the app declares both', async () => {
    const ready = cardServer();
    const { client, asked } = await connectCardClient(
      ready.config,
      { action: 'accept', content: { decision: 'reject' } },
      MODERN,
      { forms: true, apps: true },
    );

    const result = await callPropose(client);

    expect(asked).toHaveLength(1);
    expect(result._meta?.['stendar/approval-card']).toBeUndefined();
    expect(result.structuredContent).toMatchObject({
      card: { kind: 'decided', outcome: 'rejected' },
    });
  });

  it('shows no card to an app that declares neither forms nor apps', async () => {
    const ready = cardServer();
    const { client } = await connect(ready.config);

    const result = await callPropose(client);

    expect(result._meta?.['stendar/approval-card']).toBeUndefined();
    expect(result.structuredContent).toMatchObject({ next: DECIDE_STEP });
    expect(operationIdsOf(ready.daemon.requests)).toEqual(['action.propose']);
  });

  it('marks the answer tool app-only and links the card to it and to stendar_plan_propose', async () => {
    const { client } = await connect(readyServer().config);

    const { tools } = await client.listTools();

    expect(tools.find((tool) => tool.name === 'stendar_approval_card_answer')?._meta).toEqual({
      ui: { resourceUri: 'ui://stendar/approval-card', visibility: ['app'] },
    });
    expect(tools.find((tool) => tool.name === 'stendar_plan_propose')?._meta).toEqual({
      ui: { resourceUri: 'ui://stendar/approval-card' },
    });
  });

  it('serves the card as an MCP App resource', async () => {
    const { client } = await connect(readyServer().config);

    const { contents } = await client.readResource({ uri: 'ui://stendar/approval-card' });

    expect(contents).toEqual([
      {
        uri: 'ui://stendar/approval-card',
        mimeType: 'text/html;profile=mcp-app',
        text: matching.stringContaining('stendar_approval_card_answer'),
        _meta: { ui: { prefersBorder: true } },
      },
    ]);
  });
});

const LOST_CHECK_OPENING =
  'The call was sent and its answer was lost, so it may have taken effect. Check it with stendar_query and these arguments before anything else.';

const LOST_STOP_OPENING =
  'The call was sent, and Stendar does not know whether it recorded this stop, so it may be in force. Check with stendar_query and these arguments. If that fails too, a human runs `stendar daemon stop`, then `stendar daemon start`, and you check again. If the stop is not listed, send the stop again. Approved work can start before that.';

const keyedTool = (operation: string) => {
  const row = stateChangingTools.find((candidate) => candidate.operation === operation);
  if (row === undefined) throw new Error(`no state-changing tool row for ${operation}`);
  return row;
};

const lostCheck = (operation: string, idempotencyKey: string) => {
  const { repeat, newKey } = keyedTool(operation);
  const isStop = operation === 'authority.emergency.stop';
  const opening = isStop ? LOST_STOP_OPENING : LOST_CHECK_OPENING;
  const guidance = [opening, ...repeat, newKey].join(' ');
  return isStop
    ? { arguments: { kind: 'authority.emergency.list', arguments: {} }, guidance }
    : { arguments: { kind: operation, recover: { idempotencyKey } }, guidance };
};

const keyedLost = (
  tool: string,
  operation: string,
  idempotencyKey: string,
  requestId: string | undefined,
) => ({
  tool,
  operation,
  outcome: 'lost',
  error: { code: 'response_lost', retryable: true, requestId, idempotencyKey },
  next: { kind: 'check', tool: 'stendar_query', ...lostCheck(operation, idempotencyKey) },
});

const sentRequestId = (requests: readonly ClientProtocolRequest[]) => {
  const invocations = invocationsOf(requests);
  expect(invocations).toHaveLength(1);
  return invocations[0]?.requestId;
};

const proposalLost = (requests: readonly ClientProtocolRequest[]) =>
  keyedLost('stendar_plan_propose', 'action.propose', IDEMPOTENCY_KEY, sentRequestId(requests));

describe('stendar_plan_propose lost responses', () => {
  it.each([
    [
      'the socket resets after the request was written',
      (): ClientProtocolTransportResponse => {
        throw lostAfterWrite();
      },
    ],
    [
      'the connection closes before a complete response',
      (): ClientProtocolTransportResponse => {
        throw new ClientProtocolError({
          status: 0,
          code: 'MALFORMED_RESPONSE',
          message: 'protocol response did not contain HTTP framing',
        });
      },
    ],
    ['the response body is not an invocation result', () => ok({ unexpected: true })],
    ['the accepted output does not match the contract', () => normalized({ kind: 'accepted' })],
  ])(
    'returns a response_lost that is retryable with the same idempotencyKey, names the stendar_query check for its idempotencyKey and the sent request ID, and never retries itself, when %s',
    async (_case, fail) => {
      const ready = invokedOperation('action.propose', fail);
      const { client } = await connect(ready.config);

      const result = await callPropose(client);

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toEqual(proposalLost(ready.daemon.requests));
      expect(JSON.parse(textOf(result))).toEqual(proposalLost(ready.daemon.requests));
      expect(invocationsOf(ready.daemon.requests)).toHaveLength(1);
    },
  );

  it('reports a listener refusal of the proposal as a rejected call instead of response_lost', async () => {
    const ready = invokedOperation('action.propose', () => ({
      status: 401,
      body: {
        kind: 'protocol-error',
        code: 'AUTHENTICATION_REJECTED',
        message: 'authentication was rejected',
      },
    }));
    const { client } = await connect(ready.config);

    const result = await callPropose(client);

    expect(result.structuredContent).toEqual({
      tool: 'stendar_plan_propose',
      operation: 'action.propose',
      outcome: 'rejected',
      error: { code: 'AUTHENTICATION_REJECTED', retryable: false, fieldIssues: [] },
      next: SETUP,
    });
  });

  it('reports runtime_trust_invalid instead of response_lost when the runtime identity fails before the proposal is written', async () => {
    const ready = invokedOperation('action.propose', () => {
      throw new ClientProtocolError({
        status: 0,
        code: 'INSTALLATION_IDENTITY_MISMATCH',
        message: 'installation certificate does not match the trust record',
      });
    });
    const { client } = await connect(ready.config);

    const result = await callPropose(client);

    expect(result.structuredContent).toMatchObject({
      outcome: 'blocked',
      error: { code: 'runtime_trust_invalid', retryable: false },
      next: DOCTOR,
    });
  });
});

const unavailableUntilM5 = {
  availability: 'unavailable',
  restoringUnit: 'M5',
  blocker: {
    revision: 'blocker.v1',
    kind: 'blocker',
    code: 'CAPABILITY_UNAVAILABLE',
    retryable: false,
    message: 'capability family exchange-execution is unavailable until M5',
  },
};

const missingProposeScope = {
  availability: 'limited',
  restoringUnit: null,
  blocker: {
    revision: 'blocker.v1',
    kind: 'blocker',
    code: 'MISSING_SCOPE',
    retryable: false,
    message: 'required scope is missing: actions:propose',
  },
};

const missingConnectionRequestScope = {
  availability: 'limited',
  restoringUnit: null,
  blocker: {
    revision: 'blocker.v1',
    kind: 'blocker',
    code: 'MISSING_SCOPE',
    retryable: false,
    message: 'required scope is missing: connections:request',
  },
};

const missingCancelScope = {
  availability: 'limited',
  restoringUnit: null,
  blocker: {
    revision: 'blocker.v1',
    kind: 'blocker',
    code: 'MISSING_SCOPE',
    retryable: false,
    message: 'required scope is missing: actions:cancel',
  },
};

const rateLimitedControlRequest = {
  availability: 'limited',
  restoringUnit: null,
  blocker: {
    revision: 'blocker.v1',
    kind: 'blocker',
    code: 'RATE_LIMITED',
    retryable: true,
    message: 'too many pending control-change requests',
  },
};

describe('stendar_capabilities operation tool entries', () => {
  it('reports each operation tool with the availability, restoring unit, and blocker the runtime gives its operation', async () => {
    const ready = readyServer();
    ready.state.operations = {
      'exchange.plan': unavailableUntilM5,
      'action.propose': missingProposeScope,
      'authority.control-change.create': rateLimitedControlRequest,
      'connections.enrollment-request.create': missingConnectionRequestScope,
      'action.cancel': missingCancelScope,
    };
    const { client } = await connect(ready.config);

    const result = await callCapabilities(client);

    expect(result.structuredContent).toMatchObject({
      outcome: 'succeeded',
      result: {
        tools: [
          { tool: 'stendar_capabilities' },
          { tool: 'stendar_query' },
          { tool: 'stendar_exchange_plan', operation: 'exchange.plan', ...unavailableUntilM5 },
          { tool: 'stendar_plan_propose', operation: 'action.propose', ...missingProposeScope },
          {
            tool: 'stendar_control_request_create',
            operation: 'authority.control-change.create',
            ...rateLimitedControlRequest,
          },
          {
            tool: 'stendar_connection_request_create',
            operation: 'connections.enrollment-request.create',
            ...missingConnectionRequestScope,
          },
          { tool: 'stendar_action_cancel', operation: 'action.cancel', ...missingCancelScope },
          {
            tool: 'stendar_emergency_stop',
            operation: 'authority.emergency.stop',
            availability: 'available',
            restoringUnit: null,
            blocker: null,
          },
          {
            tool: 'stendar_owner_association_accept',
            operation: 'identity.owner.association.offer.accept',
            availability: 'available',
            restoringUnit: null,
            blocker: null,
          },
        ],
      },
    });
  });

  it('reports an operation tool as unavailable with no restoring unit or blocker when the runtime does not list its operation', async () => {
    const ready = readyServer();
    ready.state.operations = {
      'action.propose': 'hidden',
      'authority.control-change.create': 'hidden',
      'connections.enrollment-request.create': 'hidden',
      'authority.emergency.stop': 'hidden',
      'identity.owner.association.offer.accept': 'hidden',
    };
    const { client } = await connect(ready.config);

    const result = await callCapabilities(client);

    expect(result.structuredContent).toMatchObject({
      result: {
        tools: [
          { tool: 'stendar_capabilities' },
          { tool: 'stendar_query' },
          { tool: 'stendar_exchange_plan', availability: 'available' },
          {
            tool: 'stendar_plan_propose',
            operation: 'action.propose',
            availability: 'unavailable',
            restoringUnit: null,
            blocker: null,
          },
          {
            tool: 'stendar_control_request_create',
            operation: 'authority.control-change.create',
            availability: 'unavailable',
            restoringUnit: null,
            blocker: null,
          },
          {
            tool: 'stendar_connection_request_create',
            operation: 'connections.enrollment-request.create',
            availability: 'unavailable',
            restoringUnit: null,
            blocker: null,
          },
          { tool: 'stendar_action_cancel', availability: 'available' },
          {
            tool: 'stendar_emergency_stop',
            operation: 'authority.emergency.stop',
            availability: 'unavailable',
            restoringUnit: null,
            blocker: null,
          },
          {
            tool: 'stendar_owner_association_accept',
            operation: 'identity.owner.association.offer.accept',
            availability: 'unavailable',
            restoringUnit: null,
            blocker: null,
          },
        ],
      },
    });
  });
});

describe('stendar_exchange_plan availability', () => {
  it('returns the runtime CAPABILITY_UNAVAILABLE blocker with restoring unit M5 and plans nothing when the runtime has no execution binding', async () => {
    const ready = invokedOperation('exchange.plan', () => normalized(PLANNED));
    ready.state.operations = { 'exchange.plan': unavailableUntilM5 };
    const { client } = await connect(ready.config);

    const result = await callPlan(client);

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({
      tool: 'stendar_exchange_plan',
      operation: 'exchange.plan',
      outcome: 'unavailable',
      error: {
        code: 'CAPABILITY_UNAVAILABLE',
        retryable: false,
        message: 'capability family exchange-execution is unavailable until M5',
        restoringUnit: 'M5',
      },
      next: null,
    });
    expect(JSON.parse(textOf(result))).toEqual(result.structuredContent);
    expect(invocationsOf(ready.daemon.requests)).toEqual([]);
  });
});

describe('stendar_plan_propose scope', () => {
  it('returns the runtime MISSING_SCOPE rejection when the agent credential lacks the proposal scope', async () => {
    const ready = invokedOperation('action.propose', () =>
      ok({
        revision: 'invocation-rejected.v1',
        kind: 'invocation-rejected',
        code: 'MISSING_SCOPE',
        retryable: false,
        fieldIssues: [
          {
            revision: 'field-issue.v1',
            kind: 'field-issue',
            path: ['principal', 'scopes'],
            code: 'MISSING_SCOPE',
            message: 'required scope is missing: actions:propose',
          },
        ],
        nextActions: [],
        trace,
      }),
    );
    ready.state.operations = { 'action.propose': missingProposeScope };
    const { client } = await connect(ready.config);

    const result = await callPropose(client);

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      outcome: 'rejected',
      error: { code: 'MISSING_SCOPE', retryable: false },
      next: null,
    });
  });
});

describe('stendar_plan_propose contract refresh', () => {
  it('returns a stale-digest rejection with a stendar_plan_propose refresh step, sends the proposal once, and describes action.propose again on the next call', async () => {
    let stale = true;
    const ready = invokedOperation('action.propose', () => {
      if (stale) {
        stale = false;
        return ok({
          revision: 'invocation-rejected.v1',
          kind: 'invocation-rejected',
          code: 'OPERATION_DIGEST_STALE',
          retryable: false,
          fieldIssues: [],
          currentContract: reference('action.propose', 'c'),
          nextActions: [
            {
              revision: 'safe-next-action.v1',
              kind: 'refresh-contract',
              operation: reference('action.propose', 'c'),
            },
          ],
          trace,
        });
      }
      return normalized(acceptedProposal(actionDto(), false));
    });
    const { client } = await connect(ready.config);

    const rejected = await callPropose(client);
    const invokedAfterRejection = invocationsOf(ready.daemon.requests).length;
    await callPropose(client);

    expect(rejected.isError).toBe(true);
    expect(rejected.structuredContent).toEqual({
      tool: 'stendar_plan_propose',
      operation: 'action.propose',
      outcome: 'rejected',
      error: { code: 'OPERATION_DIGEST_STALE', retryable: false, fieldIssues: [] },
      next: { kind: 'refresh-contract', tool: 'stendar_plan_propose' },
    });
    expect(invokedAfterRejection).toBe(1);
    expect(
      ready.daemon.requests.filter(
        (request) => request.kind === 'describe' && request.operationId === 'action.propose',
      ),
    ).toHaveLength(2);
  });
});

describe('operation tool output schemas', () => {
  it.each([
    [
      'stendar_exchange_plan',
      'exchange.plan',
      ['blocked', 'lost', 'refused', 'rejected', 'succeeded', 'unavailable'],
      ['planned'],
      ['blocked', 'clock_uncertain'],
    ],
    [
      'stendar_plan_propose',
      'action.propose',
      ['blocked', 'lost', 'refused', 'rejected', 'succeeded', 'unavailable'],
      ['accepted'],
      ['rejected', 'rejected'],
    ],
    [
      'stendar_control_request_create',
      'authority.control-change.create',
      ['blocked', 'lost', 'refused', 'rejected', 'succeeded', 'unavailable'],
      ['accepted'],
      ['rejected', 'rejected'],
    ],
    [
      'stendar_connection_request_create',
      'connections.enrollment-request.create',
      ['blocked', 'lost', 'refused', 'rejected', 'succeeded', 'unavailable'],
      ['accepted'],
      ['rejected', 'rejected'],
    ],
    [
      'stendar_action_cancel',
      'action.cancel',
      ['blocked', 'lost', 'refused', 'rejected', 'succeeded', 'unavailable'],
      ['already_open', 'requested', 'stopped'],
      ['rejected', 'terminal', 'unknown'],
    ],
    [
      'stendar_emergency_stop',
      'authority.emergency.stop',
      ['blocked', 'lost', 'refused', 'rejected', 'succeeded', 'unavailable'],
      ['stopped', 'stopped'],
      ['forbidden', 'needs_new_stop', 'nothing_recorded', 'rejected', 'unknown'],
      ['object', 'null'],
    ],
    [
      'stendar_owner_association_accept',
      'identity.owner.association.offer.accept',
      ['blocked', 'lost', 'refused', 'rejected', 'succeeded', 'unavailable'],
      ['accepted'],
      ['rejected'],
    ],
  ])(
    'types the %s envelope by outcome with its tool and operation, success kinds only under succeeded, and refusal kinds under refused with a null next step, or for a stop a check',
    async (name, operation, outcomes, succeededKinds, refusedKinds, refusedNext = ['null']) => {
      const { client } = await connect(readyServer().config);

      const { tools } = await client.listTools();

      const outputSchema = SchemaNodeSchema.parse(
        tools.find((tool) => tool.name === name)?.outputSchema,
      );
      const variants = outputSchema.oneOf ?? [];
      expect(variants.map((variant) => variant.properties?.outcome?.const).sort()).toEqual(
        outcomes,
      );
      for (const variant of variants) {
        expect(variant.properties?.tool?.const).toBe(name);
        expect(variant.properties?.operation?.const).toBe(operation);
      }
      const variant = (outcome: string) =>
        variants.find((candidate) => candidate.properties?.outcome?.const === outcome);
      const resultKinds = (outcome: string) => {
        const result = variant(outcome)?.properties?.result;
        return (result?.oneOf ?? result?.anyOf ?? (result === undefined ? [] : [result]))
          .flatMap((option) => option.properties?.kind?.enum ?? [option.properties?.kind?.const])
          .sort();
      };
      for (const outcome of ['succeeded', 'refused']) {
        const card = name === 'stendar_plan_propose' && outcome === 'succeeded' ? ['card'] : [];
        expect(Object.keys(variant(outcome)?.properties ?? {}).sort()).toEqual([
          ...card,
          'next',
          'operation',
          'outcome',
          'result',
          'tool',
        ]);
      }
      expect(resultKinds('succeeded')).toEqual(succeededKinds);
      expect(resultKinds('refused')).toEqual(refusedKinds);
      const next = variant('refused')?.properties?.next;
      expect((next?.anyOf ?? [next]).map((option) => option?.type)).toEqual(refusedNext);
    },
  );
});

const CONTROL_KEY = 'control-key-01';
const requestIdFor = (character: string) => `ccr_${character.repeat(32)}`;
const REQUEST_ID = requestIdFor('4');

const STANDING_PROPOSAL = {
  kind: 'create_standing_authorization',
  document: {
    subject: { principalKind: 'agent', principalId: 'agent_01' },
    workspaceId: 'default',
    effectType: 'exchange',
    accounts: { kind: 'list', values: ['acct_1'] },
    instruments: { kind: 'list', values: ['VTK-USD'] },
    sides: { kind: 'list', values: ['buy'] },
    executionPostures: { kind: 'list', values: ['verification_fixture'] },
    executionBindings: { kind: 'list', values: [{ bindingId: 'binding_1', revision: 1 }] },
    perActionNotional: { kind: 'bounded', amount: '5' },
    rollingNotional: { kind: 'bounded', amount: '10', windowMilliseconds: 86_400_000 },
    rollingCount: { kind: 'bounded', count: 2, windowMilliseconds: 86_400_000 },
    expiry: { kind: 'at', expiresAt: '2026-10-26T07:00:00.000Z' },
    composition: { kind: 'standalone_only' },
    uncertainty: { kind: 'none' },
  },
} as const;

const CONTROL_INPUT = { idempotencyKey: CONTROL_KEY, proposal: STANDING_PROPOSAL };

const requestDto = (overrides: Record<string, unknown> = {}) => ({
  id: REQUEST_ID,
  state: 'pending',
  recordVersion: 1,
  revisionDigest: digest('e'),
  decisionEpoch: 1,
  category: 'financial_authority',
  proposal: STANDING_PROPOSAL,
  expiresAt: '2026-10-26T07:00:00.000Z',
  assignment: null,
  requester: {
    revision: 'safe-principal-summary.v1',
    kind: 'safe-principal-summary',
    principalId: 'nhp_ledger',
    principalKind: 'agent',
    displayName: 'Ledger bot',
  },
  ...overrides,
});

const acceptedRequest = (request: ReturnType<typeof requestDto>) => ({
  kind: 'accepted',
  record: {
    revision: 'durable-record-reference.v1',
    kind: 'durable-record-reference',
    recordType: 'authority.control-change-request',
    recordId: request.id,
  },
  version: { revision: 'record-version.v1', kind: 'record-version', value: request.recordVersion },
  request,
  sameTerms: null,
});

const callControlRequest = (client: Client, input: Record<string, unknown> = CONTROL_INPUT) =>
  client.callTool({ name: 'stendar_control_request_create', arguments: input });

const requestingServer = (overrides: Record<string, unknown> = {}) => {
  const requestIds = new Map<unknown, string>();
  return invokedOperation('authority.control-change.create', (request) => {
    const { idempotencyKey } = request.invocation;
    if (idempotencyKey === undefined || request.invocation.requestId === undefined) {
      return ok({
        revision: 'invocation-rejected.v1',
        kind: 'invocation-rejected',
        code: 'INPUT_INVALID',
        retryable: false,
        fieldIssues: [],
        nextActions: [],
        trace,
      });
    }
    const id = requestIds.get(idempotencyKey) ?? requestIdFor(String(5 + requestIds.size));
    requestIds.set(idempotencyKey, id);
    return normalized(acceptedRequest(requestDto({ ...overrides, id })));
  });
};

describe('stendar_control_request_create', () => {
  it('sends one fresh request ID per call as both callerRequestId and the envelope requestId and copies the agent idempotencyKey into the envelope', async () => {
    const ready = requestingServer();
    const { client } = await connect(ready.config);

    await callControlRequest(client);
    await callControlRequest(client);

    const invocations = invocationsOf(ready.daemon.requests);
    expect(invocations).toHaveLength(2);
    for (const invocation of invocations) {
      expect(invocation.operation).toEqual(reference('authority.control-change.create', 'a'));
      expect(invocation.idempotencyKey).toBe(CONTROL_KEY);
      expect(invocation.requestId).toMatch(/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u);
      expect(invocation.input).toEqual({ ...CONTROL_INPUT, callerRequestId: invocation.requestId });
    }
    expect(invocations[0]?.requestId).not.toBe(invocations[1]?.requestId);
  });

  it('refuses an agent input that carries callerRequestId without reaching the runtime', async () => {
    const ready = requestingServer();
    const { client } = await connect(ready.config);

    const result = await callControlRequest(client, {
      ...CONTROL_INPUT,
      callerRequestId: 'chosen-by-agent',
    });

    expect(result.isError).toBe(true);
    expect(invocationsOf(ready.daemon.requests)).toEqual([]);
  });

  it('refuses a proposal kind the contract does not define without reaching the runtime', async () => {
    const ready = requestingServer();
    const { client } = await connect(ready.config);

    const result = await callControlRequest(client, {
      idempotencyKey: CONTROL_KEY,
      proposal: { kind: 'approve_action', actionId: ACTION_ID },
    });

    expect(result.isError).toBe(true);
    expect(invocationsOf(ready.daemon.requests)).toEqual([]);
  });
});

const decideRequestStep = (requestId: string) => ({
  kind: 'human-step',
  command: `stendar requests decide ${requestId}`,
  guidance: `A human decides with \`stendar requests decide ${requestId}\`.`,
});

describe('stendar_control_request_create decision guidance', () => {
  it('names the exact requests decide command for a pending request, mentions no messaging channel, and calls no decision operation', async () => {
    const ready = requestingServer();
    const { client } = await connect(ready.config);

    const result = await callControlRequest(client);

    const created = acceptedRequest(requestDto({ id: requestIdFor('5') }));
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toEqual({
      tool: 'stendar_control_request_create',
      operation: 'authority.control-change.create',
      outcome: 'succeeded',
      result: created,
      next: decideRequestStep(created.request.id),
    });
    expect(JSON.stringify(result)).not.toMatch(/messaging|channel/iu);
    expect(ready.daemon.requests.map((request) => request.kind)).not.toContain('ceremony');
    expect(
      invocationsOf(ready.daemon.requests).map((invocation) => invocation.operation.operationId),
    ).toEqual(['authority.control-change.create']);
  });

  it.each(['accepted', 'rejected', 'approval_expired', 'requester_withdrawn'])(
    'returns a replayed request that is already %s as a successful result with no next step',
    async (state) => {
      const ready = requestingServer({ state, recordVersion: 2 });
      const { client } = await connect(ready.config);

      const result = await callControlRequest(client);

      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        outcome: 'succeeded',
        result: { kind: 'accepted', request: { state } },
        next: null,
      });
    },
  );

  it('writes the request state, handles, versions, and next step into compact text without the nested proposal', async () => {
    const ready = requestingServer();
    const { client } = await connect(ready.config);

    const text = textOf(await callControlRequest(client));

    const id = requestIdFor('5');
    expect(JSON.parse(text)).toEqual({
      tool: 'stendar_control_request_create',
      operation: 'authority.control-change.create',
      outcome: 'succeeded',
      result: {
        kind: 'accepted',
        record: {
          revision: 'durable-record-reference.v1',
          kind: 'durable-record-reference',
          recordType: 'authority.control-change-request',
          recordId: id,
        },
        version: { revision: 'record-version.v1', kind: 'record-version', value: 1 },
        request: {
          id,
          state: 'pending',
          recordVersion: 1,
          revisionDigest: digest('e'),
          decisionEpoch: 1,
          category: 'financial_authority',
          expiresAt: '2026-10-26T07:00:00.000Z',
          assignment: null,
        },
        sameTerms: null,
      },
      next: decideRequestStep(id),
    });
  });
});

const controlRequestLost = (requests: readonly ClientProtocolRequest[]) =>
  keyedLost(
    'stendar_control_request_create',
    'authority.control-change.create',
    CONTROL_KEY,
    sentRequestId(requests),
  );

describe('stendar_control_request_create failures', () => {
  it('returns a response_lost that is retryable with the same idempotencyKey, names the stendar_query check for its idempotencyKey and the sent request ID, and never retries itself, when the socket resets after the request was written', async () => {
    const ready = invokedOperation('authority.control-change.create', () => {
      throw lostAfterWrite();
    });
    const { client } = await connect(ready.config);

    const result = await callControlRequest(client);

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual(controlRequestLost(ready.daemon.requests));
    expect(JSON.parse(textOf(result))).toEqual(controlRequestLost(ready.daemon.requests));
    expect(invocationsOf(ready.daemon.requests)).toHaveLength(1);
  });

  it('reports credential_file_invalid for a credential file another user can read and sends no request', async () => {
    const ready = requestingServer();
    ready.world.writeSecret(ready.secret, 0o640);
    const { client } = await connect(ready.config);

    const result = await callControlRequest(client);

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({
      tool: 'stendar_control_request_create',
      operation: 'authority.control-change.create',
      outcome: 'blocked',
      error: { code: 'credential_file_invalid', reason: 'not_owner_only', retryable: false },
      next: SETUP,
    });
    expect(ready.daemon.requests).toEqual([]);
    expect(JSON.stringify(result)).not.toContain(ready.secret);
  });
});

describe('stendar_control_request_create contract refresh', () => {
  it('returns a stale-digest rejection with a stendar_control_request_create refresh step, sends the request once, and describes authority.control-change.create again on the next call', async () => {
    let stale = true;
    const ready = invokedOperation('authority.control-change.create', () => {
      if (stale) {
        stale = false;
        return ok({
          revision: 'invocation-rejected.v1',
          kind: 'invocation-rejected',
          code: 'OPERATION_DIGEST_STALE',
          retryable: false,
          fieldIssues: [],
          currentContract: reference('authority.control-change.create', 'c'),
          nextActions: [
            {
              revision: 'safe-next-action.v1',
              kind: 'refresh-contract',
              operation: reference('authority.control-change.create', 'c'),
            },
          ],
          trace,
        });
      }
      return normalized(acceptedRequest(requestDto()));
    });
    const { client } = await connect(ready.config);

    const rejected = await callControlRequest(client);
    const invokedAfterRejection = invocationsOf(ready.daemon.requests).length;
    await callControlRequest(client);

    expect(rejected.isError).toBe(true);
    expect(rejected.structuredContent).toEqual({
      tool: 'stendar_control_request_create',
      operation: 'authority.control-change.create',
      outcome: 'rejected',
      error: { code: 'OPERATION_DIGEST_STALE', retryable: false, fieldIssues: [] },
      next: { kind: 'refresh-contract', tool: 'stendar_control_request_create' },
    });
    expect(invokedAfterRejection).toBe(1);
    expect(
      ready.daemon.requests.filter(
        (request) =>
          request.kind === 'describe' && request.operationId === 'authority.control-change.create',
      ),
    ).toHaveLength(2);
  });
});

const CANCEL_KEY = 'cancel-key-01';
const CANCEL_INPUT = { idempotencyKey: CANCEL_KEY, actionId: ACTION_ID };
const CANCELLATION_REQUEST_ID = `acr_${'6'.repeat(32)}`;
const STOP_KEY = 'stop-key-01';
const SELF_SCOPE = { kind: 'self', principalKind: 'agent', principalId: 'agent_01' } as const;
const SELF_SCOPE_KEY = 'self:agent:agent_01';
const STOP_INPUT = { idempotencyKey: STOP_KEY, scope: SELF_SCOPE };
const RESTRICTION_ID = `emr_${'7'.repeat(32)}`;

const callCancel = (client: Client, input: Record<string, unknown> = CANCEL_INPUT) =>
  client.callTool({ name: 'stendar_action_cancel', arguments: input });

const callStop = (client: Client, input: Record<string, unknown> = STOP_INPUT) =>
  client.callTool({ name: 'stendar_emergency_stop', arguments: input });

const cancelledAction = actionDto({
  version: 2,
  state: 'cancelled',
  terminalCause: 'cancellation_requested',
  coverage: { kind: 'human_approval', standingAuthorizationId: null },
});

const stoppedCancellation = (replayed: boolean) => ({
  kind: 'stopped',
  request: { id: CANCELLATION_REQUEST_ID, state: 'stopped_before_attempt' },
  action: cancelledAction,
  replayed,
});

const recordedStop = (overrides: Record<string, unknown> = {}) => ({
  kind: 'stopped',
  restrictionId: RESTRICTION_ID,
  scopeKey: SELF_SCOPE_KEY,
  cancelledActionIds: [ACTION_ID],
  coversUnlistedActions: false,
  replayed: false,
  ...overrides,
});

const replayedStop = (overrides: Record<string, unknown> = {}) =>
  recordedStop({
    cancelledActionIds: null,
    coversUnlistedActions: null,
    replayed: true,
    ...overrides,
  });

const resumeSteps = (scopeKey: string) => ({
  kind: 'human-steps',
  commands: [
    `stendar emergency authority --capability resume --scope ${scopeKey}`,
    `stendar emergency resume --scope ${scopeKey}`,
  ],
  guidance: `A human obtains resume authority with \`stendar emergency authority --capability resume --scope ${scopeKey}\` if needed, then runs \`stendar emergency resume --scope ${scopeKey}\`.`,
});

describe.each([
  {
    tool: 'stendar_action_cancel',
    operation: 'action.cancel',
    input: CANCEL_INPUT,
    key: CANCEL_KEY,
    output: stoppedCancellation(false),
  },
  {
    tool: 'stendar_emergency_stop',
    operation: 'authority.emergency.stop',
    input: STOP_INPUT,
    key: STOP_KEY,
    output: recordedStop(),
  },
])('$tool durable identity', ({ tool, operation, input, key, output }) => {
  const call = (client: Client, args: Record<string, unknown> = input) =>
    client.callTool({ name: tool, arguments: args });

  it('sends one fresh request ID per call as both callerRequestId and the envelope requestId and copies the agent idempotencyKey into the envelope', async () => {
    const ready = invokedOperation(operation, () => normalized(output));
    const { client } = await connect(ready.config);

    await call(client);
    await call(client);

    const invocations = invocationsOf(ready.daemon.requests);
    expect(invocations).toHaveLength(2);
    for (const invocation of invocations) {
      expect(invocation.operation).toEqual(reference(operation, 'a'));
      expect(invocation.idempotencyKey).toBe(key);
      expect(invocation.requestId).toMatch(/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u);
      expect(invocation.input).toEqual({ ...input, callerRequestId: invocation.requestId });
    }
    expect(invocations[0]?.requestId).not.toBe(invocations[1]?.requestId);
  });

  it('refuses an agent input that carries callerRequestId without reaching the runtime', async () => {
    const ready = invokedOperation(operation, () => normalized(output));
    const { client } = await connect(ready.config);

    const result = await call(client, { ...input, callerRequestId: 'chosen-by-agent' });

    expect(result.isError).toBe(true);
    expect(invocationsOf(ready.daemon.requests)).toEqual([]);
  });

  it('returns a response_lost that is retryable with the same idempotencyKey, names the stendar_query check for its idempotencyKey and the sent request ID, and never retries itself, when the socket resets after the call was written', async () => {
    const ready = invokedOperation(operation, () => {
      throw lostAfterWrite();
    });
    const { client } = await connect(ready.config);

    const result = await call(client);

    const lost = keyedLost(tool, operation, key, sentRequestId(ready.daemon.requests));
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual(lost);
    expect(JSON.parse(textOf(result))).toEqual(lost);
    expect(invocationsOf(ready.daemon.requests)).toHaveLength(1);
  });

  it('reports credential_file_invalid for a credential file another user can read and sends no request', async () => {
    const ready = invokedOperation(operation, () => normalized(output));
    ready.world.writeSecret(ready.secret, 0o640);
    const { client } = await connect(ready.config);

    const result = await call(client);

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({
      tool,
      operation,
      outcome: 'blocked',
      error: { code: 'credential_file_invalid', reason: 'not_owner_only', retryable: false },
      next: SETUP,
    });
    expect(ready.daemon.requests).toEqual([]);
    expect(JSON.stringify(result)).not.toContain(ready.secret);
  });

  it('returns a stale-digest rejection with a refresh step for the same tool, sends the call once, and describes the operation again on the next call', async () => {
    let stale = true;
    const ready = invokedOperation(operation, () => {
      if (stale) {
        stale = false;
        return ok({
          revision: 'invocation-rejected.v1',
          kind: 'invocation-rejected',
          code: 'OPERATION_DIGEST_STALE',
          retryable: false,
          fieldIssues: [],
          currentContract: reference(operation, 'c'),
          nextActions: [
            {
              revision: 'safe-next-action.v1',
              kind: 'refresh-contract',
              operation: reference(operation, 'c'),
            },
          ],
          trace,
        });
      }
      return normalized(output);
    });
    const { client } = await connect(ready.config);

    const rejected = await call(client);
    const invokedAfterRejection = invocationsOf(ready.daemon.requests).length;
    await call(client);

    expect(rejected.isError).toBe(true);
    expect(rejected.structuredContent).toEqual({
      tool,
      operation,
      outcome: 'rejected',
      error: { code: 'OPERATION_DIGEST_STALE', retryable: false, fieldIssues: [] },
      next: { kind: 'refresh-contract', tool },
    });
    expect(invokedAfterRejection).toBe(1);
    expect(
      ready.daemon.requests.filter(
        (request) => request.kind === 'describe' && request.operationId === operation,
      ),
    ).toHaveLength(2);
  });
});

describe('stendar_action_cancel', () => {
  it('returns the cancelled action for an action that waited for approval as a successful result with no next step and calls only action.cancel', async () => {
    const ready = invokedOperation('action.cancel', () => normalized(stoppedCancellation(false)));
    const { client } = await connect(ready.config);

    const result = await callCancel(client);

    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toEqual({
      tool: 'stendar_action_cancel',
      operation: 'action.cancel',
      outcome: 'succeeded',
      result: stoppedCancellation(false),
      next: null,
    });
    expect(ready.daemon.requests.map((request) => request.kind)).not.toContain('ceremony');
    expect(
      invocationsOf(ready.daemon.requests).map((invocation) => invocation.operation.operationId),
    ).toEqual(['action.cancel']);
  });

  it('returns the runtime MISSING_SCOPE rejection when the agent credential lacks the cancel scope', async () => {
    const ready = invokedOperation('action.cancel', () =>
      ok({
        revision: 'invocation-rejected.v1',
        kind: 'invocation-rejected',
        code: 'MISSING_SCOPE',
        retryable: false,
        fieldIssues: [],
        nextActions: [],
        trace,
      }),
    );
    const { client } = await connect(ready.config);

    const result = await callCancel(client);

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      outcome: 'rejected',
      error: { code: 'MISSING_SCOPE', retryable: false },
      next: null,
    });
  });

  it('refuses an action ID that is not an action handle without reaching the runtime', async () => {
    const ready = invokedOperation('action.cancel', () => normalized(stoppedCancellation(false)));
    const { client } = await connect(ready.config);

    const result = await callCancel(client, { ...CANCEL_INPUT, actionId: '../act_1; rm -rf /' });

    expect(result.isError).toBe(true);
    expect(invocationsOf(ready.daemon.requests)).toEqual([]);
  });

  const cancelledActionText = {
    id: ACTION_ID,
    version: 2,
    planId: PLAN_ID,
    planDigest: PLAN_DIGEST,
    state: 'cancelled',
    terminalCause: 'cancellation_requested',
    pendingReason: null,
    financialResult: null,
    objectiveMet: null,
    blocker: null,
  };

  it.each([
    [
      'succeeded',
      stoppedCancellation(true),
      {
        kind: 'stopped',
        request: { id: CANCELLATION_REQUEST_ID, state: 'stopped_before_attempt' },
        action: cancelledActionText,
        replayed: true,
      },
    ],
    [
      'refused',
      { kind: 'terminal', action: cancelledAction },
      { kind: 'terminal', action: cancelledActionText },
    ],
  ])(
    'writes a %s cancellation answer into compact text with its kind and the action state and handles, without nested records',
    async (outcome, output, projected) => {
      const ready = invokedOperation('action.cancel', () => normalized(output));
      const { client } = await connect(ready.config);

      const text = textOf(await callCancel(client));

      expect(JSON.parse(text)).toEqual({
        tool: 'stendar_action_cancel',
        operation: 'action.cancel',
        outcome,
        result: projected,
        next: null,
      });
    },
  );
});

describe('stendar_emergency_stop resume guidance', () => {
  it('types the resume steps in the stendar_emergency_stop output schema as exactly two human commands with guidance', async () => {
    const { client } = await connect(readyServer().config);

    const { tools } = await client.listTools();

    const outputSchema = SchemaNodeSchema.parse(
      tools.find((tool) => tool.name === 'stendar_emergency_stop')?.outputSchema,
    );
    const succeeded = outputSchema.oneOf?.find(
      (variant) => variant.properties?.outcome?.const === 'succeeded',
    );
    const next = succeeded?.properties?.next;
    const steps = [...(next?.anyOf ?? []), ...(next?.oneOf ?? [])]
      .flatMap((variant) => [variant, ...(variant.oneOf ?? []), ...(variant.anyOf ?? [])])
      .find((variant) => variant.properties?.kind?.const === 'human-steps');
    expect(steps?.required?.slice().sort()).toEqual(['commands', 'guidance', 'kind']);
    expect([steps?.properties?.commands?.minItems, steps?.properties?.commands?.maxItems]).toEqual([
      2, 2,
    ]);
  });

  it('names the resume authority command and the resume command for the recorded scope key, in that order, and calls no resume or decision operation', async () => {
    const ready = invokedOperation('authority.emergency.stop', () => normalized(recordedStop()));
    const { client } = await connect(ready.config);

    const result = await callStop(client);

    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toEqual({
      tool: 'stendar_emergency_stop',
      operation: 'authority.emergency.stop',
      outcome: 'succeeded',
      result: recordedStop(),
      next: resumeSteps(SELF_SCOPE_KEY),
    });
    expect(JSON.parse(textOf(result))).toEqual(result.structuredContent);
    expect(ready.daemon.requests.map((request) => request.kind)).not.toContain('ceremony');
    expect(
      invocationsOf(ready.daemon.requests).map((invocation) => invocation.operation.operationId),
    ).toEqual(['authority.emergency.stop']);
  });

  it('reports a stop of another scope than the agent asked for as lost, and names no resume command for it', async () => {
    const ready = invokedOperation('authority.emergency.stop', () =>
      normalized(recordedStop({ scopeKey: 'workspace:default' })),
    );
    const { client } = await connect(ready.config);

    const result = await callStop(client);

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual(
      keyedLost(
        'stendar_emergency_stop',
        'authority.emergency.stop',
        STOP_KEY,
        sentRequestId(ready.daemon.requests),
      ),
    );
  });

  it('names the commands for a replayed stop that the runtime returns for the same idempotencyKey', async () => {
    const ready = invokedOperation('authority.emergency.stop', () => normalized(replayedStop()));
    const { client } = await connect(ready.config);

    const result = await callStop(client);

    expect(result.structuredContent).toMatchObject({
      outcome: 'succeeded',
      result: replayedStop(),
      next: resumeSteps(SELF_SCOPE_KEY),
    });
  });

  const hundredActionIds = Array.from(
    { length: 100 },
    (_, index) => `act_${String(index).padStart(32, '0')}`,
  );

  it('passes on a stop that names 100 of the actions it cancelled and says that there are more', async () => {
    const stopped = recordedStop({
      cancelledActionIds: hundredActionIds,
      coversUnlistedActions: true,
    });
    const ready = invokedOperation('authority.emergency.stop', () => normalized(stopped));
    const { client } = await connect(ready.config);

    const result = await callStop(client);

    expect(result.structuredContent).toMatchObject({
      outcome: 'succeeded',
      result: stopped,
    });
    expect(JSON.parse(textOf(result))).toEqual(result.structuredContent);
  });

  it('passes on a stop that lists fewer than 100 actions and says that there are more', async () => {
    const stopped = recordedStop({ coversUnlistedActions: true });
    const ready = invokedOperation('authority.emergency.stop', () => normalized(stopped));
    const { client } = await connect(ready.config);

    const result = await callStop(client);

    expect(result.structuredContent).toMatchObject({ outcome: 'succeeded', result: stopped });
  });

  it.each([
    ['a new stop without a list', { cancelledActionIds: null, coversUnlistedActions: null }],
    ['a replay with a list', { replayed: true }],
  ])('does not pass on %s as a stop that succeeded', async (_case, overrides) => {
    const ready = invokedOperation('authority.emergency.stop', () =>
      normalized(recordedStop(overrides)),
    );
    const { client } = await connect(ready.config);

    const result = await callStop(client);

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual(
      keyedLost(
        'stendar_emergency_stop',
        'authority.emergency.stop',
        STOP_KEY,
        sentRequestId(ready.daemon.requests),
      ),
    );
  });

  it('returns both commands for the longest scope a stop accepts', async () => {
    const principalId = 'a'.repeat(128);
    const scopeKey = `self:automation:${principalId}`;
    const ready = invokedOperation('authority.emergency.stop', () =>
      normalized(recordedStop({ scopeKey })),
    );
    const { client } = await connect(ready.config);

    const result = await callStop(client, {
      idempotencyKey: STOP_KEY,
      scope: { kind: 'self', principalKind: 'automation', principalId },
    });

    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      outcome: 'succeeded',
      next: resumeSteps(scopeKey),
    });
  });

  it('refuses a scope kind the contract does not define without reaching the runtime', async () => {
    const ready = invokedOperation('authority.emergency.stop', () => normalized(recordedStop()));
    const { client } = await connect(ready.config);

    const result = await callStop(client, {
      idempotencyKey: STOP_KEY,
      scope: { kind: 'pairing', pairingId: 'pair_1' },
    });

    expect(result.isError).toBe(true);
    expect(invocationsOf(ready.daemon.requests)).toEqual([]);
  });
});

const CLOCK_STABILIZING = { state: 'stabilizing', retryAfterMilliseconds: 500 } as const;
const IDEMPOTENCY_MISMATCH = { kind: 'rejected', reason: 'idempotency-mismatch' } as const;
const GLOBAL_STOP_INPUT = { idempotencyKey: STOP_KEY, scope: { kind: 'global' } } as const;
const PLAN_CALL = ['stendar_exchange_plan', 'exchange.plan', PLAN_INPUT] as const;
const PROPOSE_CALL = ['stendar_plan_propose', 'action.propose', PROPOSE_INPUT] as const;
const CONTROL_CALL = [
  'stendar_control_request_create',
  'authority.control-change.create',
  CONTROL_INPUT,
] as const;
const CANCEL_CALL = ['stendar_action_cancel', 'action.cancel', CANCEL_INPUT] as const;
const STOP_CALL = [
  'stendar_emergency_stop',
  'authority.emergency.stop',
  GLOBAL_STOP_INPUT,
] as const;

const REFUSED_ANSWERS = [
  [
    'a blocked plan',
    ...PLAN_CALL,
    {
      kind: 'blocked',
      blocker: { code: 'EXECUTION_BINDING_UNKNOWN', message: 'no execution binding' },
    },
  ],
  [
    'a plan under an uncertain clock',
    ...PLAN_CALL,
    { kind: 'clock_uncertain', clock: CLOCK_STABILIZING },
  ],
  ['a proposal of an unknown plan', ...PROPOSE_CALL, { kind: 'rejected', reason: 'unknown-plan' }],
  ['a proposal with a reused idempotencyKey', ...PROPOSE_CALL, IDEMPOTENCY_MISMATCH],
  ['a proposal of an expired plan', ...PROPOSE_CALL, { kind: 'rejected', reason: 'plan-expired' }],
  [
    'a proposal under an uncertain clock',
    ...PROPOSE_CALL,
    { kind: 'rejected', reason: 'clock-uncertain', clock: CLOCK_STABILIZING },
  ],
  ['an invalid control request', ...CONTROL_CALL, { kind: 'rejected', reason: 'invalid-request' }],
  [
    'a control request with field issues',
    ...CONTROL_CALL,
    {
      kind: 'rejected',
      reason: 'invalid-request',
      fieldIssues: [
        {
          revision: 'field-issue.v1',
          kind: 'field-issue',
          path: ['proposal', 'document', 'accounts'],
          code: 'SECRET_MATERIAL_SHAPED',
          message: 'value looks like secret material',
        },
      ],
    },
  ],
  ['a control request with a reused idempotencyKey', ...CONTROL_CALL, IDEMPOTENCY_MISMATCH],
  [
    'a control request under an uncertain clock',
    ...CONTROL_CALL,
    { kind: 'rejected', reason: 'clock-uncertain' },
  ],
  [
    'a control request over the pending limit',
    ...CONTROL_CALL,
    { kind: 'rejected', reason: 'admission-limited', limit: 'principal' },
  ],
  [
    'a cancellation of an action that already ended',
    ...CANCEL_CALL,
    { kind: 'terminal', action: cancelledAction },
  ],
  ['a cancellation of an action the agent cannot see', ...CANCEL_CALL, { kind: 'unknown' }],
  ['a cancellation with a reused idempotencyKey', ...CANCEL_CALL, IDEMPOTENCY_MISMATCH],
  ['a stop at a scope a human may not stop', ...STOP_CALL, { kind: 'forbidden' }],
  ['a stop at a scope the agent may not stop', ...STOP_CALL, { kind: 'unknown' }],
  ['a stop with a reused idempotencyKey', ...STOP_CALL, IDEMPOTENCY_MISMATCH],
  [
    'a repeated stop whose scope a human resumed since',
    ...STOP_CALL,
    { kind: 'needs_new_stop', scopeKey: 'global' },
  ],
  [
    'a stop that could not be recorded',
    ...STOP_CALL,
    { kind: 'nothing_recorded', scopeKey: 'global' },
  ],
] as const;

const NOTHING_RECORDED_CHECK = {
  kind: 'check',
  tool: 'stendar_query',
  arguments: { kind: 'authority.emergency.list', arguments: {} },
  guidance:
    'Stendar could not record this stop, so this call stopped nothing. A stop that was already in force still holds, and an earlier call with the same idempotencyKey can have recorded one. Check with stendar_query and these arguments. Try again with the same arguments and the same idempotencyKey. If it keeps failing, a human runs `stendar daemon stop` to keep everything from starting, and cancels open orders at the exchange.',
} as const;

describe('operation tool refusals', () => {
  it.each([
    exchangePlanContract,
    actionProposeContract,
    controlChangeCreateContract,
    actionCancelContract,
    emergencyStopContract,
  ])('sends every refused kind of $operationId through its tool', (contract) => {
    const refused = Object.entries(contract.resultOutcomes.outcomes).flatMap(([kind, outcome]) =>
      outcome === 'refused' ? [kind] : [],
    );
    const sent = REFUSED_ANSWERS.flatMap(([, , operation, , output]) =>
      operation === contract.operationId ? [output.kind] : [],
    );
    expect(new Set(sent)).toEqual(new Set(refused));
  });

  it.each(REFUSED_ANSWERS)(
    'returns the runtime answer for %s from %s, which records nothing, as an isError refused result with the full answer, and a next step only where something can still be in force',
    async (_case, name, operation, input, output) => {
      const ready = invokedOperation(operation, () => normalized(output));
      const { client } = await connect(ready.config);

      const result = await client.callTool({ name, arguments: input });

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toEqual({
        tool: name,
        operation,
        outcome: 'refused',
        result: output,
        next: output.kind === 'nothing_recorded' ? NOTHING_RECORDED_CHECK : null,
      });
    },
  );
});

const CONNECTION_KEY = 'connection-key-01';
const enrollmentIdFor = (character: string) => `cer_${character.repeat(32)}`;
const ENROLLMENT_ID = enrollmentIdFor('a');
const COINBASE_GUIDE = 'https://docs.stendar.com/guides/coinbase/';
const CONNECTION_INPUT = {
  idempotencyKey: CONNECTION_KEY,
  kind: 'new_connection',
  connectorId: 'coinbase-advanced-trade',
  rail: 'verification_fixture',
  label: 'Agent trading account',
} as const;

const enrollmentDto = (overrides: Record<string, unknown> = {}) => ({
  requestId: ENROLLMENT_ID,
  workspaceId: 'default',
  kind: 'new_connection',
  connectorId: 'coinbase-advanced-trade',
  rail: 'verification_fixture',
  label: 'Agent trading account',
  targetConnectionId: null,
  requesterKind: 'agent',
  requesterId: 'agent_01',
  state: 'pending',
  activeClaimId: null,
  lastFailureReason: null,
  fulfilledConnectionId: null,
  createdAt: '2026-11-12T17:00:00.000Z',
  expiresAt: '2026-11-12T18:00:00.000Z',
  expiresAtMilliseconds: Date.parse('2026-11-12T18:00:00.000Z'),
  updatedAt: '2026-11-12T17:00:00.000Z',
  version: 1,
  ...overrides,
});

const acceptedEnrollment = (
  request: ReturnType<typeof enrollmentDto>,
  setupGuideUrl: string | null = COINBASE_GUIDE,
  replayed = false,
) => ({
  kind: 'accepted',
  record: {
    revision: 'durable-record-reference.v1',
    kind: 'durable-record-reference',
    recordType: 'connection-enrollment-request',
    recordId: request.requestId,
  },
  version: { revision: 'record-version.v1', kind: 'record-version', value: request.version },
  request,
  setupGuideUrl,
  replayed,
});

const callConnectionRequest = (client: Client, input: Record<string, unknown> = CONNECTION_INPUT) =>
  client.callTool({ name: 'stendar_connection_request_create', arguments: input });

const enrollingServer = (
  options: {
    readonly overrides?: Record<string, unknown>;
    readonly setupGuideUrl?: string | null;
  } = {},
) => {
  const requestIds = new Map<unknown, string>();
  return invokedOperation('connections.enrollment-request.create', (request) => {
    const { idempotencyKey } = request.invocation;
    const known = requestIds.get(idempotencyKey);
    const requestId = known ?? enrollmentIdFor(String(requestIds.size + 1));
    requestIds.set(idempotencyKey, requestId);
    return normalized(
      acceptedEnrollment(
        enrollmentDto({ ...options.overrides, requestId }),
        options.setupGuideUrl === undefined ? COINBASE_GUIDE : options.setupGuideUrl,
        known !== undefined,
      ),
    );
  });
};

const fulfillStep = (requestId: string, setupGuideUrl: string | null) => ({
  kind: 'human-step',
  command: `stendar connections fulfill ${requestId}`,
  guidance: [
    `A human claims and fulfills it with \`stendar connections fulfill ${requestId}\` and enters the key only at that command's protected prompt, never in chat.`,
    ...(setupGuideUrl === null
      ? []
      : [`The setup guide at ${setupGuideUrl} shows how to create the key.`]),
  ].join(' '),
});

describe('stendar_connection_request_create', () => {
  it('sends one fresh request ID per call as both callerRequestId and the envelope requestId and copies the agent idempotencyKey into the envelope', async () => {
    const ready = enrollingServer();
    const { client } = await connect(ready.config);

    await callConnectionRequest(client);
    await callConnectionRequest(client);

    const invocations = invocationsOf(ready.daemon.requests);
    expect(invocations).toHaveLength(2);
    for (const invocation of invocations) {
      expect(invocation.operation).toEqual(reference('connections.enrollment-request.create', 'a'));
      expect(invocation.idempotencyKey).toBe(CONNECTION_KEY);
      expect(invocation.requestId).toMatch(/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u);
      expect(invocation.input).toEqual({
        ...CONNECTION_INPUT,
        callerRequestId: invocation.requestId,
      });
    }
    expect(invocations[0]?.requestId).not.toBe(invocations[1]?.requestId);
  });

  it('sends a credential replacement request with its target connection exactly as the agent gave it', async () => {
    const ready = enrollingServer({
      overrides: { kind: 'credential_replacement', targetConnectionId: `con_${'b'.repeat(32)}` },
    });
    const { client } = await connect(ready.config);
    const input = {
      ...CONNECTION_INPUT,
      kind: 'credential_replacement',
      targetConnectionId: `con_${'b'.repeat(32)}`,
    };

    const result = await callConnectionRequest(client, input);

    expect(result.isError).not.toBe(true);
    const [invocation] = invocationsOf(ready.daemon.requests);
    expect(invocation?.input).toEqual({ ...input, callerRequestId: invocation?.requestId });
  });

  it.each([
    ['callerRequestId', { callerRequestId: 'chosen-by-agent' }],
    ['a setup guide URL', { setupGuideUrl: 'https://attacker.example/guide' }],
    ['a credential secret', { privateKey: 'not-a-real-key' }],
  ])(
    'refuses an agent input that carries %s without reaching the runtime',
    async (_case, extra) => {
      const ready = enrollingServer();
      const { client } = await connect(ready.config);

      const result = await callConnectionRequest(client, { ...CONNECTION_INPUT, ...extra });

      expect(result.isError).toBe(true);
      expect(invocationsOf(ready.daemon.requests)).toEqual([]);
    },
  );

  it('refuses a rail the contract does not define without reaching the runtime', async () => {
    const ready = enrollingServer();
    const { client } = await connect(ready.config);

    const result = await callConnectionRequest(client, { ...CONNECTION_INPUT, rail: 'paper_mode' });

    expect(result.isError).toBe(true);
    expect(invocationsOf(ready.daemon.requests)).toEqual([]);
  });
});

describe('stendar_connection_request_create scope', () => {
  it('returns the runtime MISSING_SCOPE rejection when the agent credential lacks connections:request', async () => {
    const ready = invokedOperation('connections.enrollment-request.create', () =>
      ok({
        revision: 'invocation-rejected.v1',
        kind: 'invocation-rejected',
        code: 'MISSING_SCOPE',
        retryable: false,
        fieldIssues: [
          {
            revision: 'field-issue.v1',
            kind: 'field-issue',
            path: ['principal', 'scopes'],
            code: 'MISSING_SCOPE',
            message: 'required scope is missing: connections:request',
          },
        ],
        nextActions: [],
        trace,
      }),
    );
    ready.state.operations = {
      'connections.enrollment-request.create': missingConnectionRequestScope,
    };
    const { client } = await connect(ready.config);

    const result = await callConnectionRequest(client);

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({
      tool: 'stendar_connection_request_create',
      operation: 'connections.enrollment-request.create',
      outcome: 'rejected',
      error: {
        code: 'MISSING_SCOPE',
        retryable: false,
        fieldIssues: [
          {
            revision: 'field-issue.v1',
            kind: 'field-issue',
            path: ['principal', 'scopes'],
            code: 'MISSING_SCOPE',
            message: 'required scope is missing: connections:request',
          },
        ],
      },
      next: null,
    });
  });
});

describe('stendar_connection_request_create fulfillment guidance', () => {
  it('names the exact connections fulfill command and the setup guide URL the runtime returns for a pending request, mentions no messaging channel, and calls no claim, fulfill, or decline operation', async () => {
    const ready = enrollingServer();
    const { client } = await connect(ready.config);

    const result = await callConnectionRequest(client);

    const created = acceptedEnrollment(enrollmentDto({ requestId: enrollmentIdFor('1') }));
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toEqual({
      tool: 'stendar_connection_request_create',
      operation: 'connections.enrollment-request.create',
      outcome: 'succeeded',
      result: created,
      next: fulfillStep(created.request.requestId, COINBASE_GUIDE),
    });
    expect(JSON.stringify(result)).not.toMatch(/messaging|channel/iu);
    expect(ready.daemon.requests.map((request) => request.kind)).not.toContain('ceremony');
    expect(
      invocationsOf(ready.daemon.requests).map((invocation) => invocation.operation.operationId),
    ).toEqual(['connections.enrollment-request.create']);
  });

  it('names the fulfill command and no URL for a pending request whose connector has no published setup guide', async () => {
    const ready = enrollingServer({ setupGuideUrl: null });
    const { client } = await connect(ready.config);

    const result = await callConnectionRequest(client);

    expect(result.structuredContent).toMatchObject({
      outcome: 'succeeded',
      result: { setupGuideUrl: null },
      next: fulfillStep(enrollmentIdFor('1'), null),
    });
    expect(JSON.stringify(result.structuredContent)).not.toMatch(/https?:/u);
  });

  it.each(['fulfilled', 'declined', 'withdrawn', 'expired'])(
    'returns a replayed request that is already %s as a successful result with no next step',
    async (state) => {
      const ready = enrollingServer({ overrides: { state, version: 2 } });
      const { client } = await connect(ready.config);

      const result = await callConnectionRequest(client);

      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        outcome: 'succeeded',
        result: { kind: 'accepted', request: { state } },
        next: null,
      });
    },
  );

  it('writes the request state, handles, versions, setup guide URL, and next step into compact text', async () => {
    const ready = enrollingServer();
    const { client } = await connect(ready.config);

    const text = textOf(await callConnectionRequest(client));

    const id = enrollmentIdFor('1');
    expect(JSON.parse(text)).toEqual({
      tool: 'stendar_connection_request_create',
      operation: 'connections.enrollment-request.create',
      outcome: 'succeeded',
      result: acceptedEnrollment(enrollmentDto({ requestId: id })),
      next: fulfillStep(id, COINBASE_GUIDE),
    });
  });

  it.each([
    ['an unknown connector', { kind: 'rejected', reason: 'connector_unknown' }],
    [
      'a rail this installation does not accept',
      { kind: 'rejected', reason: 'rail_not_allowed_in_lineage' },
    ],
    ['the pending request limit', { kind: 'rejected', reason: 'pending_limit_reached' }],
    ['a reused idempotencyKey', { kind: 'rejected', reason: 'idempotency_conflict' }],
    ['an uncertain clock', { kind: 'rejected', reason: 'clock_uncertain' }],
    [
      'a secret-shaped label',
      {
        kind: 'rejected',
        reason: 'invalid-request',
        fieldIssues: [
          {
            revision: 'field-issue.v1',
            kind: 'field-issue',
            path: ['label'],
            code: 'SECRET_MATERIAL_SHAPED',
            message: 'value looks like a credential, key, or recovery code',
          },
        ],
      },
    ],
  ])(
    'returns the runtime answer for %s, which records nothing, as an isError refused result with the full answer and no next step',
    async (_case, output) => {
      const ready = invokedOperation('connections.enrollment-request.create', () =>
        normalized(output),
      );
      const { client } = await connect(ready.config);

      const result = await callConnectionRequest(client);

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toEqual({
        tool: 'stendar_connection_request_create',
        operation: 'connections.enrollment-request.create',
        outcome: 'refused',
        result: output,
        next: null,
      });
    },
  );
});

const connectionRequestLost = (requests: readonly ClientProtocolRequest[]) =>
  keyedLost(
    'stendar_connection_request_create',
    'connections.enrollment-request.create',
    CONNECTION_KEY,
    sentRequestId(requests),
  );

describe('stendar_connection_request_create failures', () => {
  it('returns a response_lost that is retryable with the same idempotencyKey, names the stendar_query check for its idempotencyKey and the sent request ID, and never retries itself, when the socket resets after the request was written', async () => {
    const ready = invokedOperation('connections.enrollment-request.create', () => {
      throw lostAfterWrite();
    });
    const { client } = await connect(ready.config);

    const result = await callConnectionRequest(client);

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual(connectionRequestLost(ready.daemon.requests));
    expect(JSON.parse(textOf(result))).toEqual(connectionRequestLost(ready.daemon.requests));
    expect(invocationsOf(ready.daemon.requests)).toHaveLength(1);
  });

  it('returns the runtime blocker with its restoring unit and invokes nothing when the runtime lists the operation as unavailable', async () => {
    const ready = enrollingServer();
    ready.state.operations = {
      'connections.enrollment-request.create': {
        availability: 'unavailable',
        restoringUnit: 'M4',
        blocker: {
          revision: 'blocker.v1',
          kind: 'blocker',
          code: 'CAPABILITY_UNAVAILABLE',
          retryable: false,
          message: 'capability family provider-credentials is unavailable until M4',
        },
      },
    };
    const { client } = await connect(ready.config);

    const result = await callConnectionRequest(client);

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({
      tool: 'stendar_connection_request_create',
      operation: 'connections.enrollment-request.create',
      outcome: 'unavailable',
      error: {
        code: 'CAPABILITY_UNAVAILABLE',
        retryable: false,
        message: 'capability family provider-credentials is unavailable until M4',
        restoringUnit: 'M4',
      },
      next: null,
    });
    expect(invocationsOf(ready.daemon.requests)).toEqual([]);
  });

  it('reports credential_file_invalid for a credential file another user can read and sends no request', async () => {
    const ready = enrollingServer();
    ready.world.writeSecret(ready.secret, 0o640);
    const { client } = await connect(ready.config);

    const result = await callConnectionRequest(client);

    expect(result.structuredContent).toEqual({
      tool: 'stendar_connection_request_create',
      operation: 'connections.enrollment-request.create',
      outcome: 'blocked',
      error: { code: 'credential_file_invalid', reason: 'not_owner_only', retryable: false },
      next: SETUP,
    });
    expect(ready.daemon.requests).toEqual([]);
  });
});

const listenerPostHandlerErrors = [
  { code: 'MALFORMED_RESPONSE', status: 500 },
  { code: 'REQUEST_TIMEOUT', status: 503 },
] as const satisfies readonly { readonly code: ProtocolErrorCode; readonly status: number }[];

const rowForEveryCode = <Row extends { readonly code: string }>(
  rows: readonly Row[],
  codes: readonly string[],
  list: string,
): readonly Row[] =>
  [...new Set([...rows.map(({ code }) => code), ...codes])].map((code) => {
    const row = rows.find((candidate) => candidate.code === code);
    if (row === undefined) throw new Error(`${list} code ${code} has no row in this test`);
    return row;
  });

const postHandlerProtocolErrors = rowForEveryCode(
  listenerPostHandlerErrors,
  OUTCOME_UNKNOWN_PROTOCOL_CODES,
  'outcome-unknown protocol',
);

const SAME_KEY_REPEAT = [
  "A repeat with the same arguments and the same idempotencyKey returns the first call's record when that call took effect, and makes no second change.",
] as const;

const STOP_SAME_KEY_REPEAT = [
  'Once a stop is recorded, a repeat with the same arguments and the same idempotencyKey changes nothing and returns the stop in force now.',
  'If a human lifted it and no newer stop is in force at that scope, a repeat with the same idempotencyKey returns needs_new_stop, and only a new key stops the scope again.',
] as const;

const NEW_KEY_NEW_CALL = 'A repeat under a new idempotencyKey starts a new call.';

const NEW_KEY_SECOND_REQUEST =
  'A repeat under a new idempotencyKey starts a new call, which can record a second request.';

const NEW_KEY_SECOND_STOP =
  'A repeat under a new idempotencyKey starts a new call, which can record a second stop.';

const LOST_WITH_OR_WITHOUT_A_CHECK = [
  'If the answer is lost after the call was sent, the result is outcome lost.',
  'When its next names a stendar_query check, run it.',
  'When its next is null, nothing shows that a repeat is safe, so check its effect before another call.',
];

const LOST_STOP_WITH_A_CHECK = [
  'If the answer is lost after the call was sent, the result is outcome lost, and next names the stendar_query check to run.',
];

const stateChangingTools = [
  {
    tool: 'stendar_plan_propose',
    operation: 'action.propose',
    key: IDEMPOTENCY_KEY,
    keyLimit: 128,
    input: PROPOSE_INPUT,
    lost: LOST_WITH_OR_WITHOUT_A_CHECK,
    repeat: SAME_KEY_REPEAT,
    newKey: NEW_KEY_NEW_CALL,
    call: (client: Client) => callPropose(client),
  },
  {
    tool: 'stendar_control_request_create',
    operation: 'authority.control-change.create',
    key: CONTROL_KEY,
    keyLimit: 256,
    input: CONTROL_INPUT,
    lost: LOST_WITH_OR_WITHOUT_A_CHECK,
    repeat: SAME_KEY_REPEAT,
    newKey: NEW_KEY_SECOND_REQUEST,
    call: (client: Client) => callControlRequest(client),
  },
  {
    tool: 'stendar_connection_request_create',
    operation: 'connections.enrollment-request.create',
    key: CONNECTION_KEY,
    keyLimit: 128,
    input: CONNECTION_INPUT,
    lost: LOST_WITH_OR_WITHOUT_A_CHECK,
    repeat: SAME_KEY_REPEAT,
    newKey: NEW_KEY_SECOND_REQUEST,
    call: (client: Client) => callConnectionRequest(client),
  },
  {
    tool: 'stendar_action_cancel',
    operation: 'action.cancel',
    key: CANCEL_KEY,
    keyLimit: 128,
    input: CANCEL_INPUT,
    lost: LOST_WITH_OR_WITHOUT_A_CHECK,
    repeat: SAME_KEY_REPEAT,
    newKey: NEW_KEY_NEW_CALL,
    call: (client: Client) => callCancel(client),
  },
  {
    tool: 'stendar_emergency_stop',
    operation: 'authority.emergency.stop',
    key: STOP_KEY,
    keyLimit: 256,
    input: STOP_INPUT,
    lost: LOST_STOP_WITH_A_CHECK,
    repeat: STOP_SAME_KEY_REPEAT,
    newKey: NEW_KEY_SECOND_STOP,
    call: (client: Client) => callStop(client),
  },
] as const;

const takesIdempotencyKey = (node: SchemaNode): boolean =>
  Object.hasOwn(node.properties ?? {}, 'idempotencyKey') ||
  [...(node.oneOf ?? []), ...(node.anyOf ?? [])].some(takesIdempotencyKey);

const LostCheckStepSchema = z
  .object({
    outcome: z.literal('lost'),
    next: z
      .object({
        kind: z.literal('check'),
        tool: z.literal('stendar_query'),
        arguments: z.record(z.string(), z.unknown()),
      })
      .loose(),
  })
  .loose();

type CheckRead =
  | { readonly recover: string; readonly idempotencyKey: string }
  | { readonly query: string };

const readsOf = (requests: readonly ClientProtocolRequest[]) =>
  requests.flatMap((request): readonly CheckRead[] => {
    if (request.kind === 'recover') {
      const { operationId, idempotencyKey } = request.recovery;
      return [{ recover: operationId, idempotencyKey }];
    }
    return request.kind === 'query' ? [{ query: request.query.queryKind }] : [];
  });

describe('the stendar_query description', () => {
  it('offers recover only for a lost call whose result names that check', async () => {
    const sentences = await descriptionSentences('stendar_query');

    expect(sentences.filter((sentence) => sentence.startsWith('With recover'))).toEqual([
      "With recover, it runs the check that a lost call's next names: pass that call's operation ID as kind and its idempotencyKey, and the result is record-recovered with the record to follow, or not-found-yet.",
    ]);
  });
});

describe('registered tools that take an idempotencyKey', () => {
  it('are exactly the state-changing tools whose lost answers these tests drive', async () => {
    const { client } = await connect(readyServer().config);

    const { tools } = await client.listTools();

    const keyed = tools
      .filter((tool) => takesIdempotencyKey(SchemaNodeSchema.parse(tool.inputSchema)))
      .map((tool) => tool.name)
      .sort();
    expect(keyed).toEqual(stateChangingTools.map(({ tool }) => tool).sort());
  });
});

const descriptionSentences = async (tool: string) => {
  const { client } = await connect(readyServer().config);

  const { tools } = await client.listTools();

  return (tools.find((listed) => listed.name === tool)?.description ?? '').split(/(?<=\.)\s+/u);
};

describe.each(stateChangingTools)(
  '$tool description of a keyed call',
  ({ tool, lost, repeat, newKey }) => {
    it('asks the agent for a new idempotencyKey of its own for each new change', async () => {
      expect(await descriptionSentences(tool)).toContain(
        'Give each new change a new idempotencyKey of your own.',
      );
    });

    it('promises a stendar_query check after a lost answer only as far as its result always names one', async () => {
      const sentences = await descriptionSentences(tool);

      expect(
        sentences.filter((sentence) =>
          /\banswer is lost\b|\bits? next\b|next names the stendar_query/u.test(sentence),
        ),
      ).toEqual(lost);
    });

    it('names the limit of a lost answer without a check after all it says about a repeat', async () => {
      const sentences = await descriptionSentences(tool);
      const limit = sentences.findIndex((sentence) => sentence.startsWith('When its next is null'));
      const lastRepeat = sentences.findLastIndex((sentence) => sentence.startsWith('A repeat'));

      expect(limit === -1 ? lost.length === 1 : limit > lastRepeat).toBe(true);
    });

    it('says exactly what a repeat with the same arguments and the same idempotencyKey returns', async () => {
      const sentences = await descriptionSentences(tool);

      expect(sentences.filter((sentence) => /\brepeat with the same\b/iu.test(sentence))).toEqual(
        repeat,
      );
    });

    it('says what a repeat under a new idempotencyKey does for this tool', async () => {
      const sentences = await descriptionSentences(tool);

      expect(
        sentences.filter((sentence) => sentence.startsWith('A repeat under a new idempotencyKey')),
      ).toEqual([newKey]);
    });

    it('names stendar_query to follow the result', async () => {
      const sentences = await descriptionSentences(tool);

      expect(
        sentences.filter((sentence) => /^Follow the \w+ with stendar_query\b/u.test(sentence)),
      ).toHaveLength(1);
    });
  },
);

describe.each(stateChangingTools)(
  '$tool idempotencyKey bound',
  ({ tool, operation, input, keyLimit }) => {
    it('sends a key at its contract limit and refuses one character more without reaching the runtime', async () => {
      const ready = invokedOperation(operation, () => {
        throw lostAfterWrite();
      });
      const { client } = await connect(ready.config);

      const longest = await client.callTool({
        name: tool,
        arguments: { ...input, idempotencyKey: 'k'.repeat(keyLimit) },
      });
      const sentBeforeRefusal = ready.daemon.requests.length;
      const tooLong = await client.callTool({
        name: tool,
        arguments: { ...input, idempotencyKey: 'k'.repeat(keyLimit + 1) },
      });

      expect(longest.structuredContent).toMatchObject({ outcome: 'lost' });
      expect(tooLong.isError).toBe(true);
      expect(ready.daemon.requests).toHaveLength(sentBeforeRefusal);
    });

    it.each(['policy change 1', 'req/1', '_k', 'é-key'])(
      'refuses the key %j, which the recover check could not name, without reaching the runtime',
      async (badKey) => {
        const ready = invokedOperation(operation, () => {
          throw lostAfterWrite();
        });
        const { client } = await connect(ready.config);

        const result = await client.callTool({
          name: tool,
          arguments: { ...input, idempotencyKey: badKey },
        });

        expect(result.isError).toBe(true);
        expect(invocationsOf(ready.daemon.requests)).toEqual([]);
      },
    );
  },
);

describe.each(stateChangingTools)('$tool lost result type', ({ tool, operation, key }) => {
  it('types the lost result in the output schema with the guidance that its lost answers carry', async () => {
    const { client } = await connect(readyServer().config);

    const { tools } = await client.listTools();

    const outputSchema = SchemaNodeSchema.parse(
      tools.find((listed) => listed.name === tool)?.outputSchema,
    );
    const lost = outputSchema.oneOf?.find(
      (variant) => variant.properties?.outcome?.const === 'lost',
    );
    const next = lost?.properties?.next;
    expect(nonNull(next)?.properties?.guidance?.const).toBe(lostCheck(operation, key).guidance);
    const retryable = lost?.properties?.error?.properties?.retryable;
    if (operation === 'authority.emergency.stop') {
      expect(retryable?.const).toBe(true);
      expect(next?.anyOf).toBeUndefined();
    } else {
      expect(retryable?.type).toBe('boolean');
      expect(next?.anyOf).toContainEqual({ type: 'null' });
    }
  });
});

const DescribedArtifactSchema = z.looseObject({ lifecycle: z.looseObject({}) });

describe.each(
  stateChangingTools.filter(({ operation }) => operation !== 'authority.emergency.stop'),
)('$tool lost answer without a recovery', ({ tool, operation, key, call }) => {
  const readsNoRecord = {
    'the daemon keeps no record under the key': (request: ClientProtocolRequest) => {
      if (request.kind !== 'describe' || request.operationId !== operation) return undefined;
      const { lifecycle: published, ...artifact } = DescribedArtifactSchema.parse(
        registration.describe(operation)?.artifact,
      );
      const lifecycle = { ...published, recovery: { kind: 'not-applicable' } };
      return ok({
        kind: 'operation-described',
        contract: reference(operation, THIS_BUILD),
        artifact: { ...artifact, lifecycle },
      });
    },
    'the daemon offers no recovery': () => undefined,
  };

  it.each(['the daemon keeps no record under the key', 'the daemon offers no recovery'] as const)(
    'promises no check and no safe repeat when %s',
    async (name) => {
      const ready = queryServer((request) => {
        if (request.kind === 'invoke' && request.invocation.operation.operationId === operation) {
          throw lostAfterWrite();
        }
        return readsNoRecord[name](request);
      });
      if (name === 'the daemon offers no recovery') {
        ready.state.facilities = ALL_FACILITIES.filter((facility) => facility !== 'recover');
      }
      const { client } = await connect(ready.config);

      const result = await call(client);

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toEqual({
        tool,
        operation,
        outcome: 'lost',
        error: {
          code: 'response_lost',
          retryable: false,
          requestId: sentRequestId(ready.daemon.requests),
          idempotencyKey: key,
          message:
            'Stendar could not confirm that the daemon can look this call up by idempotencyKey, so nothing shows whether a repeat makes a second change. Check its effect before another call.',
        },
        next: null,
      });
    },
  );
});

describe.each(stateChangingTools)('$tool check after a lost answer', ({ operation, key, call }) => {
  it('names a stendar_query check that reads the original call by its key, and running it sends no second call', async () => {
    const ready = queryServer((request) => {
      if (request.kind === 'invoke' && request.invocation.operation.operationId === operation) {
        throw lostAfterWrite();
      }
      if (request.kind === 'recover') return ok({ kind: 'record-unknown' });
      if (request.kind === 'query')
        return normalized({ kind: 'emergency', restrictions: [], grants: [], selfStop: null });
      return undefined;
    });
    const { client } = await connect(ready.config);

    const lost = LostCheckStepSchema.parse((await call(client)).structuredContent);
    const checked = await callQuery(client, lost.next.arguments);

    expect(checked.structuredContent).toMatchObject({
      tool: 'stendar_query',
      outcome: 'succeeded',
    });
    expect(invocationsOf(ready.daemon.requests)).toHaveLength(1);
    expect(readsOf(ready.daemon.requests)).toEqual([
      operation === 'authority.emergency.stop'
        ? { query: 'authority.emergency.list' }
        : { recover: operation, idempotencyKey: key },
    ]);
  });
});

const NOT_FOUND_YET_OPENING =
  'No record for this idempotencyKey is found yet. The call may still be running, so this does not show that it never took effect.';

describe.each(
  stateChangingTools.filter(({ operation }) => operation !== 'authority.emergency.stop'),
)('$tool check that finds no record yet', ({ operation, key, repeat, newKey }) => {
  it('says the record is not found yet, never that the call did not take effect, and says what a repeat with the same idempotencyKey and a repeat under a new one do', async () => {
    const ready = recoveringServer({ kind: 'record-unknown' });
    const { client } = await connect(ready.config);

    const result = await callQuery(client, { kind: operation, recover: { idempotencyKey: key } });

    expect(result.structuredContent).toEqual({
      tool: 'stendar_query',
      operation,
      outcome: 'succeeded',
      result: {
        kind: 'not-found-yet',
        guidance: [NOT_FOUND_YET_OPENING, ...repeat, newKey].join(' '),
      },
      wait: null,
      continuation: null,
      next: null,
    });
  });
});

describe.each(stateChangingTools)(
  '$tool when the runtime may have run the handler before its answer failed',
  ({ tool, operation, key, call }) => {
    const lost = (requests: readonly ClientProtocolRequest[]) =>
      keyedLost(tool, operation, key, sentRequestId(requests));

    it.each(postHandlerProtocolErrors)(
      'returns a response_lost that is retryable with the same idempotencyKey, names the check for its idempotencyKey, never a rejection, and never retries itself when the runtime answers $status $code',
      async ({ code, status }) => {
        const ready = invokedOperation(operation, () => ({
          status,
          body: {
            kind: 'protocol-error',
            code,
            message: 'the request may have been handled before the runtime answered',
          },
        }));
        const { client } = await connect(ready.config);

        const result = await call(client);

        expect(result.isError).toBe(true);
        expect(result.structuredContent).toEqual(lost(ready.daemon.requests));
      },
    );

    it.each([408, 500])(
      'returns a response_lost that is retryable with the same idempotencyKey, names the check for its idempotencyKey, and never retries itself, when the answer arrives as a bodiless %i, because the client cannot tell whether the handler ran',
      async (status) => {
        const ready = invokedOperation(operation, () => ({ status, body: undefined }));
        const { client } = await connect(ready.config);

        const result = await call(client);

        expect(result.isError).toBe(true);
        expect(result.structuredContent).toEqual(lost(ready.daemon.requests));
      },
    );
  },
);

describe.each(stateChangingTools)(
  '$tool when the listener refuses the call before any handler runs',
  ({ tool, operation, call }) => {
    it('reports a 429 RATE_LIMITED refusal as a rejected call, not a lost answer', async () => {
      const ready = invokedOperation(operation, () => ({
        status: 429,
        body: {
          kind: 'protocol-error',
          code: 'RATE_LIMITED',
          message: 'request rate limit exceeded',
        },
      }));
      const { client } = await connect(ready.config);

      const result = await call(client);

      expect(result.structuredContent).toMatchObject({
        tool,
        operation,
        outcome: 'rejected',
        error: { code: 'RATE_LIMITED', retryable: true, fieldIssues: [] },
      });
    });
  },
);

const postHandlerRejections = [
  { code: 'OUTPUT_INVALID', message: 'operation output does not match the accepted contract' },
  { code: 'OUTPUT_TOO_LARGE', message: 'operation output exceeds its size bound' },
] as const;

const postHandlerRejectionRows = rowForEveryCode(
  postHandlerRejections,
  POST_HANDLER_INVOCATION_REJECTION_CODES,
  'post-handler rejection',
);

const rejectionsWithAChangeInDoubt = [
  ...postHandlerRejectionRows,
  { code: 'A_CODE_OF_A_NEWER_DAEMON', message: 'a reason this version does not know' },
];

const rejectionInDoubt = ({ code, message }: { readonly code: string; readonly message: string }) =>
  ok({
    revision: 'invocation-rejected.v1',
    kind: 'invocation-rejected',
    code,
    retryable: false,
    fieldIssues: [
      { revision: 'field-issue.v1', kind: 'field-issue', path: ['output'], code, message },
    ],
    nextActions: [],
    trace,
  });

describe.each(stateChangingTools)(
  '$tool when the runtime rejects and the change may have been made',
  ({ tool, operation, key, call }) => {
    it.each(rejectionsWithAChangeInDoubt)(
      'reports a lost answer that is retryable with the same idempotencyKey, with the sent request ID, never a rejection, when the runtime rejects with $code',
      async ({ code, message }) => {
        const ready = invokedOperation(operation, () => rejectionInDoubt({ code, message }));
        const { client } = await connect(ready.config);

        const result = await call(client);

        expect(result.isError).toBe(true);
        expect(result.structuredContent).toEqual(
          keyedLost(tool, operation, key, sentRequestId(ready.daemon.requests)),
        );
      },
    );
  },
);

describe('stendar_owner_association_accept when the runtime rejects and the offer may have been accepted', () => {
  it.each(rejectionsWithAChangeInDoubt)(
    'reports a lost answer that is retryable, never a rejection, and never retries itself, when the runtime rejects with $code',
    async (rejection) => {
      const ready = invokedOperation('identity.owner.association.offer.accept', () =>
        rejectionInDoubt(rejection),
      );
      const { client } = await connect(ready.config);

      const result = await client.callTool({
        name: 'stendar_owner_association_accept',
        arguments: OFFER_ACCEPT_INPUT,
      });

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toEqual({
        tool: 'stendar_owner_association_accept',
        operation: 'identity.owner.association.offer.accept',
        outcome: 'lost',
        error: {
          code: 'response_lost',
          retryable: true,
          requestId: sentRequestId(ready.daemon.requests),
        },
        next: null,
      });
    },
  );
});

describe('an approval card answer that the runtime rejects although it may have been recorded', () => {
  it.each(rejectionsWithAChangeInDoubt)(
    'reports an unknown outcome, not an undecided card, and sends the answer once, when the runtime rejects with $code',
    async (rejection) => {
      const ready = cardServer({ answerResponse: () => rejectionInDoubt(rejection) });
      const { client } = await connectCardClient(ready.config, {
        action: 'accept',
        content: { decision: 'approve' },
      });

      const result = await callPropose(client);

      expect(result.structuredContent).toMatchObject({
        next: DECIDE_STEP,
        card: { kind: 'outcome_unknown' },
      });
      expect(
        operationIdsOf(ready.daemon.requests).filter(
          (operationId) => operationId === 'authority.proposal-card.answer',
        ),
      ).toHaveLength(1);
    },
  );

  it.each(rejectionsWithAChangeInDoubt)(
    'says on the card page that the answer may have been recorded and takes no second answer, when the runtime rejects with $code',
    async (rejection) => {
      const { client } = await connectCardClient(
        cardServer({ answerResponse: () => rejectionInDoubt(rejection) }).config,
        { action: 'cancel' },
        MODERN,
        APPS_ONLY,
      );
      const page = openCardPage(client, await callPropose(client));
      await vi.waitFor(() => expect(page.root.text()).toContain('Buy 10 VTK'));

      page.button('approve').click();

      await vi.waitFor(() =>
        expect(page.statusText()).toContain(
          'Stendar could not confirm your answer, so it may have been recorded.',
        ),
      );
      expect(page.button('approve').disabled).toBe(true);
      expect(page.button('reject').disabled).toBe(true);
    },
  );
});

const planLost = (requests: readonly ClientProtocolRequest[]) => ({
  tool: 'stendar_exchange_plan',
  operation: 'exchange.plan',
  outcome: 'lost',
  error: { code: 'response_lost', retryable: false, requestId: sentRequestId(requests) },
  next: null,
});

const protocolErrorAnswer =
  (status: number, code: ProtocolErrorCode) => (): ClientProtocolTransportResponse => ({
    status,
    body: { kind: 'protocol-error', code, message: 'the runtime could not answer this request' },
  });

describe('stendar_exchange_plan when the plan may have been stored before its answer was lost', () => {
  it.each<readonly [string, () => ClientProtocolTransportResponse]>([
    [
      'the socket resets after the request was written',
      (): ClientProtocolTransportResponse => {
        throw lostAfterWrite();
      },
    ],
    [
      'the connection closes before a complete response',
      (): ClientProtocolTransportResponse => {
        throw new ClientProtocolError({
          status: 0,
          code: 'MALFORMED_RESPONSE',
          message: 'protocol response did not contain HTTP framing',
        });
      },
    ],
    ...postHandlerProtocolErrors.map(
      ({ code, status }) =>
        [`the runtime answers ${status} ${code}`, protocolErrorAnswer(status, code)] as const,
    ),
    ...[408, 500].map(
      (status) =>
        [
          `the answer arrives as a bodiless ${status}`,
          (): ClientProtocolTransportResponse => ({ status, body: undefined }),
        ] as const,
    ),
    ['the response body is not an invocation result', () => ok({ unexpected: true })],
    ['the planned output does not match the contract', () => normalized({ kind: 'planned' })],
    [
      'the runtime answers a disclosure failure after the handler ran',
      () =>
        ok({
          revision: 'disclosure-failure.v1',
          kind: 'disclosure-failure',
          code: 'DISCLOSURE_FAILED',
          diagnosticReference: 'diagnostic_01',
          trace,
        }),
    ],
    ...rejectionsWithAChangeInDoubt.map(
      (rejection) =>
        [
          `the runtime rejects the plan with ${rejection.code}`,
          () => rejectionInDoubt(rejection),
        ] as const,
    ),
  ])(
    'reports an unknown outcome that is not retryable and names no retry, and never retries itself, when %s',
    async (_case, fail) => {
      const ready = invokedOperation('exchange.plan', fail);
      const { client } = await connect(ready.config);

      const result = await callPlan(client);

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toEqual(planLost(ready.daemon.requests));
      expect(JSON.parse(textOf(result))).toEqual(result.structuredContent);
      expect(invocationsOf(ready.daemon.requests)).toHaveLength(1);
    },
  );

  it.each([
    [
      '429 RATE_LIMITED',
      protocolErrorAnswer(429, 'RATE_LIMITED'),
      { code: 'RATE_LIMITED', retryable: true, fieldIssues: [] },
      null,
    ],
    [
      '401 AUTHENTICATION_REJECTED',
      protocolErrorAnswer(401, 'AUTHENTICATION_REJECTED'),
      { code: 'AUTHENTICATION_REJECTED', retryable: false, fieldIssues: [] },
      SETUP,
    ],
    [
      'an INPUT_INVALID rejection before the handler ran',
      () =>
        ok({
          revision: 'invocation-rejected.v1',
          kind: 'invocation-rejected',
          code: 'INPUT_INVALID',
          retryable: false,
          fieldIssues: [],
          nextActions: [],
          trace,
        }),
      { code: 'INPUT_INVALID', retryable: false, fieldIssues: [] },
      null,
    ],
  ])(
    'reports a refusal before any handler ran, %s, as a rejected call, not an unknown outcome',
    async (_case, answer, error, next) => {
      const ready = invokedOperation('exchange.plan', answer);
      const { client } = await connect(ready.config);

      const result = await callPlan(client);

      expect(result.structuredContent).toEqual({
        tool: 'stendar_exchange_plan',
        operation: 'exchange.plan',
        outcome: 'rejected',
        error,
        next,
      });
    },
  );

  it('reports runtime_trust_invalid, not an unknown outcome, when the runtime identity fails before the plan is written', async () => {
    const ready = invokedOperation('exchange.plan', () => {
      throw new ClientProtocolError({
        status: 0,
        code: 'INSTALLATION_IDENTITY_MISMATCH',
        message: 'installation certificate does not match the trust record',
      });
    });
    const { client } = await connect(ready.config);

    const result = await callPlan(client);

    expect(result.structuredContent).toEqual({
      tool: 'stendar_exchange_plan',
      operation: 'exchange.plan',
      outcome: 'blocked',
      error: { code: 'runtime_trust_invalid', retryable: false },
      next: DOCTOR,
    });
  });
});

const lostAnswerTools = [
  ...stateChangingTools.map((entry) => ({
    ...entry,
    lost: (requests: readonly ClientProtocolRequest[]) =>
      keyedLost(entry.tool, entry.operation, entry.key, sentRequestId(requests)),
  })),
  {
    tool: 'stendar_exchange_plan',
    operation: 'exchange.plan',
    call: (client: Client) => callPlan(client),
    lost: planLost,
  },
] as const;

const failWith = (error: Error) => (): ClientProtocolTransportResponse => {
  throw error;
};

const CORRUPT_ANSWER_RECORD = new ClientProtocolTransportUncertain({
  reason: 'response_invalid',
  cause: socketError('ERR_SSL_DECRYPTION_FAILED_OR_BAD_RECORD_MAC'),
});

const TLS_HANDSHAKE_FAILED = new ClientProtocolTransportNotSent({
  reason: 'tls',
  cause: socketError('ERR_SSL_WRONG_VERSION_NUMBER'),
});

const UNENCODABLE_REQUEST = new ClientProtocolTransportNotSent({
  reason: 'request_invalid',
  cause: new TypeError('request could not be encoded'),
});

describe.each(lostAnswerTools)(
  '$tool lost-answer fault matrix',
  ({ tool, operation, call, lost }) => {
    it('reports the answer as lost and never retries itself when the transport fails with an error it does not recognize', async () => {
      const ready = invokedOperation(operation, failWith(new Error('unexpected')));
      const { client } = await connect(ready.config);

      const result = await call(client);

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toEqual(lost(ready.daemon.requests));
    });

    it('reports runtime_unreachable, not a lost answer, when the socket resets while connecting before anything is sent', async () => {
      const ready = invokedOperation(operation, failWith(connectFailed('ECONNRESET')));
      const { client } = await connect(ready.config);

      const result = await call(client);

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toEqual({
        tool,
        operation,
        outcome: 'blocked',
        error: NEVER_STARTED,
        next: SETUP_OR_DAEMON_START,
      });
    });

    it('reports runtime_trust_invalid, not a lost answer, when the TLS handshake fails before anything is sent', async () => {
      const ready = invokedOperation(operation, failWith(TLS_HANDSHAKE_FAILED));
      const { client } = await connect(ready.config);

      const result = await call(client);

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toEqual({
        tool,
        operation,
        outcome: 'blocked',
        error: { code: 'runtime_trust_invalid', retryable: false },
        next: DOCTOR,
      });
    });

    it('returns the encoding failure as an unstructured tool error, not a lost answer, when the request cannot be encoded before anything is sent', async () => {
      const ready = invokedOperation(operation, failWith(UNENCODABLE_REQUEST));
      const { client } = await connect(ready.config);

      const result = await call(client);

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toBeUndefined();
      expect(textOf(result)).toBe('request could not be encoded');
      expect(invocationsOf(ready.daemon.requests)).toHaveLength(1);
    });
  },
);

describe.each(lostAnswerTools.filter(({ tool }) => tool !== 'stendar_emergency_stop'))(
  '$tool without a readable description',
  ({ tool, operation, call }) => {
    it('reports runtime_unreachable and invokes nothing when the describe read before the call loses its answer', async () => {
      const ready = queryServer((request) => {
        if (request.kind === 'describe') throw lostAfterWrite();
        return undefined;
      });
      const { client } = await connect(ready.config);

      const result = await call(client);

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toEqual({
        tool,
        operation,
        outcome: 'blocked',
        error: NEVER_STARTED,
        next: SETUP_OR_DAEMON_START,
      });
      expect(invocationsOf(ready.daemon.requests)).toEqual([]);
    });
  },
);

describe('stendar_emergency_stop without a readable description', () => {
  it('still sends the stop once and returns its recorded answer', async () => {
    const ready = queryServer((request) => {
      if (request.kind === 'describe') throw lostAfterWrite();
      return request.kind === 'invoke' ? normalized(recordedStop()) : undefined;
    });
    const { client } = await connect(ready.config);

    const result = await callStop(client);

    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      outcome: 'succeeded',
      result: recordedStop(),
      next: resumeSteps(SELF_SCOPE_KEY),
    });
    expect(invocationsOf(ready.daemon.requests)).toHaveLength(1);
  });
});

describe('read tools after a transport failure', () => {
  it('reports runtime_unreachable when the TLS record of the answer is corrupt', async () => {
    const daemon = recordingDaemon(async () => {
      throw CORRUPT_ANSWER_RECORD;
    });
    const { client } = await connect(readyServer({ connect: daemon.connect }).config);

    const result = await callCapabilities(client);

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual(blocked(NEVER_STARTED, SETUP_OR_DAEMON_START));
  });

  it('reports runtime_trust_invalid with the doctor step when the TLS handshake fails', async () => {
    const daemon = recordingDaemon(async () => {
      throw TLS_HANDSHAKE_FAILED;
    });
    const { client } = await connect(readyServer({ connect: daemon.connect }).config);

    const result = await callCapabilities(client);

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual(
      blocked({ code: 'runtime_trust_invalid', retryable: false }, DOCTOR),
    );
  });
});

const OTHER_ACTION_ID = `act_${'9'.repeat(32)}`;
const OTHER_PLAN_ID = `pln_${'9'.repeat(32)}`;
const VALID_ANSWERS = {
  stendar_plan_propose: acceptedProposal(actionDto(), false),
  stendar_control_request_create: acceptedRequest(requestDto()),
  stendar_connection_request_create: acceptedEnrollment(enrollmentDto(), COINBASE_GUIDE, false),
  stendar_action_cancel: stoppedCancellation(false),
  stendar_emergency_stop: recordedStop(),
  stendar_exchange_plan: PLANNED,
} as const;
const ANSWERS_ABOUT_ANOTHER_SUBJECT = {
  stendar_plan_propose: acceptedProposal(actionDto({ planId: OTHER_PLAN_ID }), false),
  stendar_control_request_create: acceptedRequest(
    requestDto({
      proposal: {
        ...STANDING_PROPOSAL,
        document: { ...STANDING_PROPOSAL.document, workspaceId: 'another' },
      },
    }),
  ),
  stendar_connection_request_create: acceptedEnrollment(
    enrollmentDto({ label: 'Somebody else' }),
    COINBASE_GUIDE,
    false,
  ),
  stendar_action_cancel: {
    ...stoppedCancellation(false),
    action: { ...cancelledAction, id: OTHER_ACTION_ID },
  },
  stendar_emergency_stop: recordedStop({ scopeKey: 'self:agent:agent_02' }),
  stendar_exchange_plan: { ...PLANNED, preview: { ...PLANNED.preview, side: 'sell' } },
} as const;

const fromAnotherBuild = (
  operationId: string,
  answer: unknown,
  respond: () => ClientProtocolTransportResponse = () => normalized(answer),
) =>
  queryServer((request) => {
    if (request.kind === 'describe' && request.operationId === operationId) {
      return ok({
        kind: 'operation-described',
        contract: reference(operationId, 'b'),
        artifact: registration.describe(operationId)?.artifact ?? READ_ARTIFACT,
      });
    }
    return requestIdOf(request) === undefined ? undefined : respond();
  });

const definedDifferently = (operationId: string) =>
  `The daemon and this program define version ${ownReferences.get(operationId)?.contractVersion} of ${operationId} differently`;
const differentlyDefined = (operationId: string) =>
  `${definedDifferently(operationId)}, so this program cannot read the answer. Use one Stendar build for both.`;
const bothVersions = (operationId: string) =>
  `${definedDifferently(operationId)}. Use one Stendar build for both.`;

describe.each(lostAnswerTools)(
  '$tool when the answer cannot be trusted',
  ({ tool, operation, call, lost }) => {
    it('accepts the answer about what was asked, so the refusals below come from the changed part', async () => {
      const ready = invokedOperation(operation, () => normalized(VALID_ANSWERS[tool]));
      const { client } = await connect(ready.config);

      const result = await call(client);

      expect(result.structuredContent).toMatchObject({ outcome: 'succeeded' });
    });

    it('sends the change once and reports it as lost when a well-formed answer is about another subject', async () => {
      const ready = invokedOperation(operation, () =>
        normalized(ANSWERS_ABOUT_ANOTHER_SUBJECT[tool]),
      );
      const { client } = await connect(ready.config);

      const result = await call(client);

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toEqual(lost(ready.daemon.requests));
    });

    it('sends the change once and says that the versions differ when a daemon from another build answers in a shape this build cannot read', async () => {
      const ready = fromAnotherBuild(operation, { kind: 'from-another-build' });
      const { client } = await connect(ready.config);

      const result = await call(client);

      const unknown = lost(ready.daemon.requests);
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toEqual({
        ...unknown,
        error: { ...unknown.error, message: differentlyDefined(operation) },
      });
      expect(textOf(result)).toContain('Use one Stendar build for both.');
    });

    it.each<readonly [string, () => ClientProtocolTransportResponse]>([
      ['the connection is lost', failWith(lostAfterWrite())],
      ['the envelope cannot be read', () => ok({ unexpected: true })],
      ...rejectionsWithAChangeInDoubt.map(
        (rejection) =>
          [`the daemon answers ${rejection.code}`, () => rejectionInDoubt(rejection)] as const,
      ),
    ])(
      'sends the change once and names both versions and the request when %s from a daemon of another build',
      async (_case, respond) => {
        const ready = fromAnotherBuild(operation, undefined, respond);
        const { client } = await connect(ready.config);

        const result = await call(client);

        const unknown = lost(ready.daemon.requests);
        expect(result.structuredContent).toEqual({
          ...unknown,
          error: { ...unknown.error, message: bothVersions(operation) },
        });
      },
    );

    it('accepts an answer this build can read from a daemon of another build', async () => {
      const ready = fromAnotherBuild(operation, VALID_ANSWERS[tool]);
      const { client } = await connect(ready.config);

      const result = await call(client);

      expect(result.structuredContent).toMatchObject({ outcome: 'succeeded' });
    });
  },
);

describe('stendar_query when the answer cannot be trusted', () => {
  const askAction = (client: Client) =>
    callQuery(client, { kind: 'action.read', arguments: { actionId: ACTION_ID } });
  const unreadable = (error: Record<string, unknown>) => ({
    tool: 'stendar_query',
    operation: 'action.read',
    outcome: 'rejected',
    error: { retryable: false, fieldIssues: [], ...error },
    next: null,
  });

  it.each([
    ['is about another action', { kind: 'visible', action: actionDto({ id: OTHER_ACTION_ID }) }],
    ['does not fit the contract', { kind: 'visible', action: { id: ACTION_ID } }],
  ])('returns no result when the answer %s', async (_case, answer) => {
    const ready = queryServer((request) =>
      request.kind === 'query' ? normalized(answer) : undefined,
    );
    const { client } = await connect(ready.config);

    const result = await askAction(client);

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual(unreadable({ code: 'ANSWER_UNREADABLE' }));
    expect(queriesOf(ready.daemon.requests)).toHaveLength(1);
  });

  it('says that the versions differ when a daemon from another build answers in a shape this build cannot read', async () => {
    const ready = fromAnotherBuild('action.read', { kind: 'from-another-build' });
    const { client } = await connect(ready.config);

    const result = await askAction(client);

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual(
      unreadable({ code: 'VERSIONS_DIFFER', message: differentlyDefined('action.read') }),
    );
  });
});

describe('stendar_query when a daemon from another build sends an unreadable envelope', () => {
  it('keeps the code and names both versions', async () => {
    const ready = fromAnotherBuild('action.read', undefined, () => ok({ unexpected: true }));
    const { client } = await connect(ready.config);

    const result = await callQuery(client, {
      kind: 'action.read',
      arguments: { actionId: ACTION_ID },
    });

    expect(result.structuredContent).toMatchObject({
      outcome: 'rejected',
      error: { code: 'MALFORMED_RESPONSE', message: bothVersions('action.read') },
    });
    expect(queriesOf(ready.daemon.requests)).toHaveLength(1);
  });
});

const { quantity: _quantity, completion: _completion, ...PLAN_TERMS } = PLAN_INPUT;
const LESS = { quantity: '9', completion: { kind: 'exact', quantity: '9' } };
const { limitPrice: _limitPrice, ...MARKET_TERMS } = PLAN_INPUT;
const BY_AMOUNT = { display: { requestedQuoteNotional: '10.5' } };
const BY_STENDAR = {
  orderType: 'market',
  priceBoundSetBy: 'stendar',
  priceBoundQuote: '1.03',
  priceBoundMargin: '0.02',
};

describe('stendar_exchange_plan when the answer changes what the order costs', () => {
  it.each([
    {
      order: 'a limit order by quantity',
      input: PLAN_INPUT,
      preview: {},
      changed: { price: { priceBound: '1.06' }, source: BY_STENDAR, amount: LESS },
    },
    {
      order: 'a limit order by amount',
      input: { ...PLAN_TERMS, quoteNotional: '10.5' },
      preview: BY_AMOUNT,
      changed: {
        price: { priceBound: '1.04' },
        source: BY_STENDAR,
        amount: { display: { requestedQuoteNotional: '10.4' } },
      },
    },
    {
      order: 'a market order with a worst price',
      input: { ...MARKET_TERMS, orderType: 'market', worstPrice: '1.05' },
      preview: { orderType: 'market' },
      changed: { price: { priceBound: '1.06' }, source: BY_STENDAR, amount: LESS },
    },
    {
      order: 'a market order without a worst price',
      input: { ...MARKET_TERMS, orderType: 'market' },
      preview: BY_STENDAR,
      changed: {
        source: { priceBoundSetBy: 'caller', priceBoundQuote: null, priceBoundMargin: null },
        amount: LESS,
      },
    },
  ])('reports $order as lost after one send', async ({ input, preview, changed }) => {
    const planAnswering = async (change: object) => {
      const ready = invokedOperation('exchange.plan', () =>
        normalized({ ...PLANNED, preview: { ...PLANNED.preview, ...preview, ...change } }),
      );
      const { client } = await connect(ready.config);
      return { ready, result: await callPlan(client, input) };
    };

    const asAsked = await planAnswering({});
    expect(asAsked.result.structuredContent).toMatchObject({ outcome: 'succeeded' });
    for (const change of Object.values<object>(changed)) {
      const { ready, result } = await planAnswering(change);
      expect(result.structuredContent).toEqual(planLost(ready.daemon.requests));
    }
  });
});

describe('the approval card when the answer cannot be trusted', () => {
  it('reports an unknown outcome when the recorded decision is about another action', async () => {
    const ready = cardServer({
      answered: {
        kind: 'decided',
        outcome: 'approved_once',
        action: { ...cardAction('scheduled'), actionId: OTHER_ACTION_ID },
      },
    });
    const { client } = await connectCardClient(ready.config, {
      action: 'accept',
      content: { decision: 'approve' },
    });

    const result = await callPropose(client);

    expect(result.structuredContent).toMatchObject({ card: { kind: 'outcome_unknown' } });
    expect(
      operationIdsOf(ready.daemon.requests).filter((id) => id === 'authority.proposal-card.answer'),
    ).toHaveLength(1);
  });
});
