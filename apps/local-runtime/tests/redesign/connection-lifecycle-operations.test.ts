import path from 'node:path';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import { WaitRequestSchema } from '@stendar/client-protocol';
import { OperationIdSchema } from '@stendar/control/contracts/domain-envelopes';
import {
  CONNECTION_CREDENTIAL_ALGORITHM,
  CONNECTION_ENROLLMENT_REQUEST_RECORD_TYPE,
  CONNECTION_RECORD_TYPE,
} from '@stendar/connections';
import {
  blockConnection,
  createConnection,
  generateConnectionId,
  generateCredentialHandle,
  initializeObservationStatus,
  readConnection,
} from '@stendar/connections/assembly';
import { openSqliteProductDatabase } from '../../src/adapters/sqlite-product-database.js';
import { UndeclaredRegistration } from '../../src/composition/daemon.js';
import { recordingExecutionBindingAssembly } from './exchange-lifecycle-binding.js';
import { agentClient, issueAgent, type Human } from './exchange-lifecycle-flow.js';
import {
  authedClient,
  authenticateHuman,
  cleanupCompositionHarness,
  invokeOperation,
  invokeSecret,
  recordOf,
  registrationInventoryWithout,
  startInProcessDaemon,
  temporaryLayout,
  textField,
  type DaemonEndpoints,
} from './composition-harness.js';
import { matching } from '../../../../tests/matchers.js';

afterEach(() => cleanupCompositionHarness());

const M4_AGENT_OPERATION_IDS = [
  'connections.enrollment-request.create',
  'connections.enrollment-request.read',
  'connections.enrollment-request.list',
  'connections.enrollment-request.withdraw',
  'connections.read',
  'connections.list',
];

const M4_OPERATION_IDS_NOT_VISIBLE_TO_CONNECTIONS_AGENT = [
  'connections.enrollment-request.claim',
  'connections.enrollment-request.fulfill',
  'connections.enrollment-request.decline',
  'connections.observe',
  'connections.disconnect',
  'books.balances.list',
];

const M4_OPERATION_IDS = [
  ...M4_AGENT_OPERATION_IDS,
  ...M4_OPERATION_IDS_NOT_VISIBLE_TO_CONNECTIONS_AGENT,
];

const M4_AGENT_SCOPES = ['connections:request', 'connections:read'];

const sorted = (values: readonly string[]) => [...values].sort();

const createRequestAsAgent = async (
  daemon: DaemonEndpoints,
  credentialSecret: string,
  label: string,
) => {
  const idempotencyKey = `create-${label}`;
  const callerRequestId = `caller-create-${label}`;
  const created = recordOf(
    recordOf(
      await invokeSecret(
        daemon,
        credentialSecret,
        'connections.enrollment-request.create',
        {
          kind: 'new_connection',
          connectorId: 'coinbase-advanced-trade',
          rail: 'live_rail',
          idempotencyKey,
          callerRequestId,
        },
        { idempotencyKey, requestId: callerRequestId },
      ),
    )?.output,
  );
  if (created?.kind !== 'accepted') {
    throw new Error(`expected an accepted request ${JSON.stringify(created)}`);
  }
  const record = recordOf(created.record);
  const version = recordOf(created.version);
  return {
    idempotencyKey,
    requestId: textField(record, 'recordId'),
    workspaceId: textField(created.request, 'workspaceId'),
    record,
    version,
    versionValue: Number(version?.value),
  };
};

const waitOn = (
  recordType: typeof CONNECTION_ENROLLMENT_REQUEST_RECORD_TYPE | typeof CONNECTION_RECORD_TYPE,
  recordId: string,
  version: number,
  requestId: string,
  durationMs = 50,
) =>
  WaitRequestSchema.parse({
    record: {
      revision: 'durable-record-reference.v1',
      kind: 'durable-record-reference',
      recordType,
      recordId,
    },
    lastObservedVersion: { revision: 'record-version.v1', kind: 'record-version', value: version },
    durationMs,
    requestId,
  });

const plantConnection = (input: {
  readonly stateDirectory: string;
  readonly workspaceId: string;
  readonly state: 'active' | 'blocked';
}) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const resource = yield* openSqliteProductDatabase({
          databasePath: path.join(input.stateDirectory, 'product.sqlite'),
          busyTimeoutMs: 2_000,
        });
        if (resource.kind !== 'healthy') throw new Error('expected a healthy product database');
        const access = {
          queryRows: (
            context: Parameters<typeof resource.readTransaction>[0],
            sql: string,
            parameters?: readonly unknown[],
          ) => resource.readTransaction(context).queryRows(sql, parameters),
          execute: (
            context: Parameters<typeof resource.writeTransaction>[0],
            sql: string,
            parameters?: readonly unknown[],
          ) => resource.writeTransaction(context).execute(sql, parameters),
        };
        const recordedAt = new Date().toISOString();
        const portfolioUuid = '1b4e28ba-2fa1-41d2-883f-0016d3cca427';
        return yield* resource.write((context) =>
          Effect.sync(() => {
            const connection = createConnection(context, {
              access,
              recordedAt,
              connection: {
                connectionId: generateConnectionId(),
                workspaceId: input.workspaceId,
                connectorId: 'coinbase-advanced-trade',
                connectorRevision: 1,
                rail: 'live_rail',
                label: null,
                accountBinding: {
                  providerAccountRef: portfolioUuid,
                  accountKind: 'DEFAULT',
                  booksAccountId: `coinbase:live:${portfolioUuid}`,
                },
                settlementAsset: 'USD',
                credential: {
                  handle: generateCredentialHandle(),
                  keyName: 'organizations/org-623/apiKeys/key-623',
                  fingerprint: 'a'.repeat(64),
                  algorithm: CONNECTION_CREDENTIAL_ALGORITHM,
                },
                permissions: {
                  canView: true,
                  canTrade: false,
                  canTransfer: false,
                  observedAt: recordedAt,
                },
                warnings: [],
                transferOverride: false,
              },
            });
            initializeObservationStatus(context, {
              access,
              connectionId: connection.connectionId,
              nowMilliseconds: Date.parse(recordedAt),
              recordedAt,
            });
            return {
              connection:
                input.state === 'blocked'
                  ? blockConnection(context, {
                      access,
                      connectionId: connection.connectionId,
                      reason: 'credential_rejected',
                      recordedAt,
                    })
                  : connection,
              recordedAt,
            };
          }),
        );
      }),
    ),
  );

const plantActiveConnection = async (stateDirectory: string, workspaceId: string) =>
  (
    await plantConnection({
      stateDirectory,
      workspaceId,
      state: 'active',
    })
  ).connection;

const connectionStoreState = (input: {
  readonly stateDirectory: string;
  readonly connectionId: ReturnType<typeof createConnection>['connectionId'];
}) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const resource = yield* openSqliteProductDatabase({
          databasePath: path.join(input.stateDirectory, 'product.sqlite'),
          busyTimeoutMs: 2_000,
        });
        if (resource.kind !== 'healthy') throw new Error('expected a healthy product database');
        const access = {
          queryRows: (
            context: Parameters<typeof resource.readTransaction>[0],
            sql: string,
            parameters?: readonly unknown[],
          ) => resource.readTransaction(context).queryRows(sql, parameters),
        };
        return yield* resource.read((context) =>
          Effect.sync(() => readConnection(context, { access, connectionId: input.connectionId })),
        );
      }),
    ),
  );

const decideRequestAsHuman = async (
  daemon: DaemonEndpoints,
  human: Human,
  operationId: 'connections.enrollment-request.claim' | 'connections.enrollment-request.decline',
  requestId: string,
  label: string,
) => {
  const idempotencyKey = `${label}-key`;
  const callerRequestId = `${label}-caller`;
  const decided = recordOf(
    recordOf(
      await invokeOperation(
        daemon,
        human.privateKey,
        human.session,
        operationId,
        { idempotencyKey, callerRequestId, requestId },
        `invoke-${label}`,
        { idempotencyKey, requestId: callerRequestId },
      ),
    )?.output,
  );
  if (decided?.kind !== 'accepted') {
    throw new Error(`expected ${operationId} to be accepted ${JSON.stringify(decided)}`);
  }
  return {
    idempotencyKey,
    record: recordOf(decided.record),
    version: recordOf(decided.version),
  };
};

const PENDING_WAIT_MS = 1_000;

const waitInFlight = () =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, 150);
  });

const describedHumanInvocation = async (
  daemon: DaemonEndpoints,
  human: Human,
  operationId: string,
) => {
  const described = await authedClient(
    daemon,
    human.privateKey,
    human.session,
    Buffer.from('{}'),
    `describe-${operationId}`,
  ).describe(OperationIdSchema.parse(operationId));
  if (described.kind !== 'operation-described') {
    throw new Error(`${operationId} was not described ${JSON.stringify(described)}`);
  }
  return (
    input: {
      readonly idempotencyKey: string;
      readonly callerRequestId: string;
      readonly [field: string]: unknown;
    },
    label: string,
  ) => {
    const invocation = {
      operation: described.contract,
      input,
      idempotencyKey: input.idempotencyKey,
      requestId: input.callerRequestId,
    };
    return authedClient(
      daemon,
      human.privateKey,
      human.session,
      Buffer.from(JSON.stringify(invocation)),
      `invoke-${label}`,
    ).invoke(invocation);
  };
};

const acceptedOutput = (invoked: unknown) => {
  const output = recordOf(recordOf(invoked)?.output);
  if (output?.kind !== 'accepted') {
    throw new Error(`expected an accepted output ${JSON.stringify(invoked)}`);
  }
  return { ...output, record: recordOf(output.record), version: recordOf(output.version) };
};

const recoveryRequest = (operationId: string, idempotencyKey: string, requestId: string) => ({
  operationId: OperationIdSchema.parse(operationId),
  idempotencyKey,
  requestId,
});

const recoverAsHuman = (
  daemon: DaemonEndpoints,
  human: Human,
  operationId: string,
  idempotencyKey: string,
  requestId: string,
) => {
  const request = recoveryRequest(operationId, idempotencyKey, requestId);
  return authedClient(
    daemon,
    human.privateKey,
    human.session,
    Buffer.from(JSON.stringify(request)),
    requestId,
  ).recover(request);
};

const humanDiscovery = async (daemon: DaemonEndpoints, human: Human) =>
  (
    await authedClient(
      daemon,
      human.privateKey,
      human.session,
      Buffer.from('{}'),
      'human-capabilities',
    ).capabilities()
  ).operations.map((operation) => operation.operationId);

describe('connection lifecycle operations in the production composition', () => {
  it('lists every M4 operation for the human, reports provider-credentials and connector-sync active, and no longer registers connector.sync on a daemon started with no input', async () => {
    const daemon = await startInProcessDaemon({ layout: temporaryLayout() });
    const human = await authenticateHuman(daemon, 'global');
    const discovered = await humanDiscovery(daemon, human);
    expect(discovered).toEqual(matching.arrayContaining(M4_OPERATION_IDS));
    expect(discovered).not.toContain('connector.sync');
    const status = await invokeOperation(
      daemon,
      human.privateKey,
      human.session,
      'lifecycle.status',
      {},
      'm4-status',
    );
    expect(status).toMatchObject({
      kind: 'normalized-result',
      output: {
        families: matching.arrayContaining([
          { family: 'provider-credentials', status: 'active', restoringUnit: null },
          { family: 'connector-sync', status: 'active', restoringUnit: null },
        ]),
      },
    });
  }, 120_000);

  it('lets a human issue an agent credential with connections:request and connections:read, after which the agent discovers exactly the six agent-facing M4 operations and no other M4 operation is visible to this agent', async () => {
    const daemon = await startInProcessDaemon({ layout: temporaryLayout() });
    const human = await authenticateHuman(daemon, 'global');
    const agent = await issueAgent(daemon, human, 'connections-agent', M4_AGENT_SCOPES);
    const client = agentClient(daemon, agent.credentialSecret);
    const discovered = (await client.capabilities()).operations.map(
      (operation) => operation.operationId,
    );
    expect(
      sorted(discovered.filter((operationId) => M4_OPERATION_IDS.includes(operationId))),
    ).toStrictEqual(sorted(M4_AGENT_OPERATION_IDS));
    for (const operationId of M4_OPERATION_IDS_NOT_VISIBLE_TO_CONNECTIONS_AGENT) {
      await expect(client.describe(OperationIdSchema.parse(operationId))).resolves.toStrictEqual({
        kind: 'operation-unavailable',
      });
    }
  }, 120_000);

  it('passes the registration comparison on a verification lineage and lists every M4 operation for its human', async () => {
    const daemon = await startInProcessDaemon({
      layout: temporaryLayout(),
      lineagePosture: 'verification_fixture',
      executionBindings: [
        recordingExecutionBindingAssembly({
          bindingId: 'verification-venue',
          executionPosture: 'verification_fixture',
        }).assembly,
      ],
    });
    const human = await authenticateHuman(daemon, 'global');
    expect(await humanDiscovery(daemon, human)).toEqual(matching.arrayContaining(M4_OPERATION_IDS));
  }, 120_000);

  it('recovers the enrollment request an agent created by its creation key through the generic recover facility after the response is lost', async () => {
    const daemon = await startInProcessDaemon({ layout: temporaryLayout() });
    const human = await authenticateHuman(daemon, 'global');
    const agent = await issueAgent(daemon, human, 'requester', M4_AGENT_SCOPES);
    const created = await createRequestAsAgent(daemon, agent.credentialSecret, 'lost');
    await expect(
      agentClient(daemon, agent.credentialSecret).recover(
        recoveryRequest('connections.enrollment-request.create', created.idempotencyKey, 'recover'),
      ),
    ).resolves.toStrictEqual({
      kind: 'record-recovered',
      record: created.record,
      version: created.version,
    });
  }, 120_000);

  it('answers record-unknown to another agent and to an agent without connections:request recovering the creation key of a request it did not create', async () => {
    const daemon = await startInProcessDaemon({ layout: temporaryLayout() });
    const human = await authenticateHuman(daemon, 'global');
    const creator = await issueAgent(daemon, human, 'creator', M4_AGENT_SCOPES);
    const other = await issueAgent(daemon, human, 'other', M4_AGENT_SCOPES);
    const reader = await issueAgent(daemon, human, 'reader', ['connections:read']);
    const created = await createRequestAsAgent(daemon, creator.credentialSecret, 'guarded');
    for (const credentialSecret of [other.credentialSecret, reader.credentialSecret]) {
      await expect(
        agentClient(daemon, credentialSecret).recover(
          recoveryRequest(
            'connections.enrollment-request.create',
            created.idempotencyKey,
            'recover-foreign',
          ),
        ),
      ).resolves.toStrictEqual({ kind: 'record-unknown' });
    }
  }, 120_000);

  it('answers record-unknown when a creation key is recovered under another connections operation ID', async () => {
    const daemon = await startInProcessDaemon({ layout: temporaryLayout() });
    const human = await authenticateHuman(daemon, 'global');
    const agent = await issueAgent(daemon, human, 'requester', M4_AGENT_SCOPES);
    const created = await createRequestAsAgent(daemon, agent.credentialSecret, 'mismatch');
    await expect(
      agentClient(daemon, agent.credentialSecret).recover(
        recoveryRequest(
          'connections.enrollment-request.withdraw',
          created.idempotencyKey,
          'recover-mismatch',
        ),
      ),
    ).resolves.toStrictEqual({ kind: 'record-unknown' });
  }, 120_000);

  it('recovers a human claim by its key as the claimed enrollment request at the version the claim committed', async () => {
    const daemon = await startInProcessDaemon({ layout: temporaryLayout() });
    const human = await authenticateHuman(daemon, 'global');
    const agent = await issueAgent(daemon, human, 'requester', M4_AGENT_SCOPES);
    const created = await createRequestAsAgent(daemon, agent.credentialSecret, 'claimed');
    const claimed = await decideRequestAsHuman(
      daemon,
      human,
      'connections.enrollment-request.claim',
      created.requestId,
      'claim',
    );
    expect(claimed.record).toStrictEqual(created.record);
    await expect(
      recoverAsHuman(
        daemon,
        human,
        'connections.enrollment-request.claim',
        claimed.idempotencyKey,
        'recover-claim',
      ),
    ).resolves.toStrictEqual({
      kind: 'record-recovered',
      record: created.record,
      version: claimed.version,
    });
  }, 120_000);

  it('wakes a pending agent wait on its enrollment request with the changed version when the human declines the request', async () => {
    const daemon = await startInProcessDaemon({ layout: temporaryLayout() });
    const human = await authenticateHuman(daemon, 'global');
    const agent = await issueAgent(daemon, human, 'waiter', M4_AGENT_SCOPES);
    const created = await createRequestAsAgent(daemon, agent.credentialSecret, 'declined');
    const decline = await describedHumanInvocation(
      daemon,
      human,
      'connections.enrollment-request.decline',
    );
    const pending = agentClient(daemon, agent.credentialSecret).wait(
      waitOn(
        CONNECTION_ENROLLMENT_REQUEST_RECORD_TYPE,
        created.requestId,
        created.versionValue,
        'wait-pending',
        PENDING_WAIT_MS,
      ),
    );
    await waitInFlight();
    const declined = acceptedOutput(
      await decline(
        {
          idempotencyKey: 'decline-key',
          callerRequestId: 'decline-caller',
          requestId: created.requestId,
        },
        'decline',
      ),
    );
    expect(await pending).toStrictEqual({
      kind: 'record-changed',
      record: created.record,
      version: declined.version,
      value: null,
    });
    expect(Number(declined.version?.value)).toBeGreaterThan(created.versionValue);
  }, 120_000);

  it('answers a wait on an enrollment request by another agent or by an agent without connections:request exactly as a wait on an unknown request', async () => {
    const daemon = await startInProcessDaemon({ layout: temporaryLayout() });
    const human = await authenticateHuman(daemon, 'global');
    const creator = await issueAgent(daemon, human, 'creator', M4_AGENT_SCOPES);
    const other = await issueAgent(daemon, human, 'other', M4_AGENT_SCOPES);
    const reader = await issueAgent(daemon, human, 'reader', ['connections:read']);
    const created = await createRequestAsAgent(daemon, creator.credentialSecret, 'foreign');
    await decideRequestAsHuman(
      daemon,
      human,
      'connections.enrollment-request.decline',
      created.requestId,
      'decline-foreign',
    );
    const unknownRequestId = `cer_${'0'.repeat(32)}`;
    for (const credentialSecret of [other.credentialSecret, reader.credentialSecret]) {
      const client = agentClient(daemon, credentialSecret);
      const foreign = await client.wait(
        waitOn(CONNECTION_ENROLLMENT_REQUEST_RECORD_TYPE, created.requestId, 1, 'wait-foreign'),
      );
      const unknown = await client.wait(
        waitOn(CONNECTION_ENROLLMENT_REQUEST_RECORD_TYPE, unknownRequestId, 1, 'wait-unknown'),
      );
      expect(foreign).toStrictEqual({
        ...unknown,
        record: waitOn(CONNECTION_ENROLLMENT_REQUEST_RECORD_TYPE, created.requestId, 1, 'x').record,
      });
      expect(foreign).toMatchObject({ kind: 'record-unchanged', version: { value: 1 } });
    }
  }, 120_000);

  it('returns the human disconnect version from an atomically seeded blocked connection in the agent workspace', async () => {
    const daemon = await startInProcessDaemon({ layout: temporaryLayout() });
    const human = await authenticateHuman(daemon, 'global');
    const reader = await issueAgent(daemon, human, 'reader', ['connections:read']);
    const requester = await issueAgent(daemon, human, 'requester', ['connections:request']);
    const created = await createRequestAsAgent(
      daemon,
      requester.credentialSecret,
      'blocked-workspace',
    );
    const { connection } = await plantConnection({
      stateDirectory: daemon.stateDirectory,
      workspaceId: created.workspaceId,
      state: 'blocked',
    });
    const seeded = await connectionStoreState({
      stateDirectory: daemon.stateDirectory,
      connectionId: connection.connectionId,
    });
    expect(seeded).toMatchObject({
      state: 'blocked',
      blockedReason: 'credential_rejected',
      version: 2,
    });
    const disconnect = await describedHumanInvocation(daemon, human, 'connections.disconnect');
    const waiting = agentClient(daemon, reader.credentialSecret).wait(
      waitOn(
        CONNECTION_RECORD_TYPE,
        connection.connectionId,
        connection.version,
        'wait-blocked-disconnect',
        PENDING_WAIT_MS,
      ),
    );
    const disconnected = acceptedOutput(
      await disconnect(
        {
          idempotencyKey: 'blocked-disconnect-key',
          callerRequestId: 'blocked-disconnect-caller',
          connectionId: connection.connectionId,
        },
        'blocked-disconnect',
      ),
    );
    expect(disconnected).toMatchObject({
      connection: { state: 'disconnected', version: 3 },
      version: { value: 3 },
    });
    expect(await waiting).toStrictEqual({
      kind: 'record-changed',
      record: disconnected.record,
      version: disconnected.version,
      value: null,
    });
    const stored = await connectionStoreState({
      stateDirectory: daemon.stateDirectory,
      connectionId: connection.connectionId,
    });
    expect(stored).toMatchObject({
      state: 'disconnected',
      blockedReason: null,
      version: 3,
      updatedAt: textField(recordOf(recordOf(disconnected)?.connection), 'updatedAt'),
    });
  }, 120_000);

  it('returns a newer committed connection version after an active connection is disconnected by the human', async () => {
    const daemon = await startInProcessDaemon({ layout: temporaryLayout() });
    const human = await authenticateHuman(daemon, 'global');
    const reader = await issueAgent(daemon, human, 'reader', ['connections:read']);
    const requester = await issueAgent(daemon, human, 'requester', ['connections:request']);
    const created = await createRequestAsAgent(daemon, requester.credentialSecret, 'workspace');
    const connection = await plantActiveConnection(daemon.stateDirectory, created.workspaceId);
    const disconnect = await describedHumanInvocation(daemon, human, 'connections.disconnect');
    const disconnected = acceptedOutput(
      await disconnect(
        {
          idempotencyKey: 'disconnect-key',
          callerRequestId: 'disconnect-caller',
          connectionId: connection.connectionId,
        },
        'disconnect',
      ),
    );
    expect(disconnected).toMatchObject({ connection: { state: 'disconnected' } });
    const changed = await agentClient(daemon, reader.credentialSecret).wait(
      waitOn(
        CONNECTION_RECORD_TYPE,
        connection.connectionId,
        connection.version,
        'wait-after-disconnect',
        PENDING_WAIT_MS,
      ),
    );
    expect(changed).toMatchObject({
      kind: 'record-changed',
      record: disconnected.record,
      value: null,
    });
    const changedVersion = Number(recordOf(recordOf(changed)?.version)?.value);
    expect(changedVersion).toBeGreaterThan(connection.version);
    const disconnectVersion = Number(disconnected.version?.value);
    const stored = await connectionStoreState({
      stateDirectory: daemon.stateDirectory,
      connectionId: connection.connectionId,
    });
    expect(changedVersion).toBe(disconnectVersion);
    expect(stored).toMatchObject({
      state: 'disconnected',
      blockedReason: null,
      version: disconnectVersion,
      updatedAt: textField(recordOf(recordOf(disconnected)?.connection), 'updatedAt'),
    });
  }, 120_000);

  it('answers a wait on a connection by an agent without connections:read exactly as a wait on an unknown connection', async () => {
    const daemon = await startInProcessDaemon({ layout: temporaryLayout() });
    const human = await authenticateHuman(daemon, 'global');
    const requester = await issueAgent(daemon, human, 'requester', ['connections:request']);
    const created = await createRequestAsAgent(daemon, requester.credentialSecret, 'unread');
    const connection = await plantActiveConnection(daemon.stateDirectory, created.workspaceId);
    const client = agentClient(daemon, requester.credentialSecret);
    const unread = await client.wait(
      waitOn(CONNECTION_RECORD_TYPE, connection.connectionId, 1, 'wait-unread'),
    );
    const unknown = await client.wait(
      waitOn(CONNECTION_RECORD_TYPE, `con_${'0'.repeat(32)}`, 1, 'wait-unknown'),
    );
    expect(unread).toStrictEqual({
      ...unknown,
      record: waitOn(CONNECTION_RECORD_TYPE, connection.connectionId, 1, 'x').record,
    });
    expect(unread).toMatchObject({ kind: 'record-unchanged', version: { value: 1 } });
  }, 120_000);

  it('fails startup with UndeclaredRegistration naming the operation when the registration inventory omits one M4 registration', async () => {
    const started = startInProcessDaemon({
      layout: temporaryLayout(),
      registrationInventory: registrationInventoryWithout({
        namespace: 'connections.enrollment-request.create',
        registeredByModuleId: 'local-runtime-connections',
      }),
    });
    const failure: unknown = await started.then(
      () => undefined,
      (error: unknown) => (error instanceof Error ? error.cause : error),
    );
    expect(failure).toBeInstanceOf(UndeclaredRegistration);
    expect(failure).toMatchObject({ namespace: 'connections.enrollment-request.create' });
  }, 120_000);
});
