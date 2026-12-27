import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import { CeremonyMethodSchema, createClientProtocolClient } from '@stendar/client-protocol';
import type { AuditPersistence, AuditService } from '@stendar/control/audit';
import { makeAuditExportOperation, makeAuditReadOperation } from '@stendar/control/audit/assembly';
import {
  describeScopedOperation,
  listScopedOperations,
  makeOperationDispatcher,
  makeOperationRegistry,
} from '@stendar/control/contracts/assembly';
import {
  HumanSessionPrincipalContextSchema,
  NonHumanCredentialPrincipalContextSchema,
  OperationIdSchema,
  OperationReferenceSchema,
  TraceCorrelationSchema,
  type OperationReference,
} from '@stendar/control/contracts/domain-envelopes';
import { humanId } from '@stendar/control/identity';
import {
  IDENTITY_PERSISTENCE_DEFINITIONS,
  commitEnrollmentHuman,
} from '@stendar/control/identity/assembly';
import { readEnrollmentState } from '@stendar/control/identity/enrollment/assembly';
import { ENROLLMENT_PERSISTENCE_DEFINITIONS } from '@stendar/control/identity/enrollment/assembly';
import { LIFECYCLE_CAPABILITY_ACTIVATION } from '@stendar/control/lifecycle';
import { LIFECYCLE_PERSISTENCE_DEFINITIONS } from '@stendar/control/lifecycle/assembly';
import {
  lifecyclePlaceholderOperations,
  makeLifecycleStatusOperation,
} from '@stendar/control/lifecycle/assembly';
import { type TransactionContext, StoredRow, StoredRows } from '@stendar/control/resources';
import { startTlsLocalIpcTestListener } from '../fixtures/redesign/tls-local-ipc-listener.js';

const transactionContext = (value: unknown): TransactionContext => {
  if (typeof value !== 'object' || value === null) {
    throw new TypeError('transaction context is missing');
  }
  return Object.freeze(value) as TransactionContext;
};

const humanPrincipal = HumanSessionPrincipalContextSchema.parse({
  authenticator: { methodClass: 'secret-knowledge', strength: 'single-factor' },
  authenticatedAt: '2026-09-24T00:00:00.000Z',
  authorityEpoch: 1,
  humanId: 'human_01',
  kind: 'human-session',
  runtimeInstanceId: 'runtime_01',
  scopes: ['audit:read', 'audit:verify'],
  sessionId: 'session_01',
  workspaceId: 'workspace_01',
});

const agentPrincipal = NonHumanCredentialPrincipalContextSchema.parse({
  credentialId: 'credential_01',
  expiresAt: '2026-09-25T00:00:00.000Z',
  kind: 'non-human-credential',
  principalId: 'agent_01',
  principalKind: 'agent',
  revocationVersion: 1,
  scopes: [],
  workspaceId: 'workspace_01',
});

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { force: true, recursive: true });
});

const emptyPersistence = (): AuditPersistence => ({
  append: () => {
    throw new Error('this fixture only reads and exports audit records');
  },
  lastStoredPlace: () => Effect.succeed(0),
  read: () => Effect.succeed({ nextAfterOrdinal: null, records: [] }),
  readChain: () => Effect.succeed([]),
  readEvidenceManifests: () => Effect.succeed([]),
  readEvidenceSigningLineage: () => Effect.succeed(null),
  readExportPage: () => Effect.succeed([]),
  verify: () => Effect.succeed({ checkedRecords: 0, ok: true }),
  writeEvidenceManifest: () => undefined,
  writeEvidenceSigningLineage: () => undefined,
});

const catalogRegistry = () => {
  const service = { readDisclosed: emptyPersistence().readChain } as unknown as AuditService;
  return makeOperationRegistry([
    makeAuditReadOperation({
      cursorKey: Buffer.alloc(32, 3),
      now: () => 0,
      service,
    }),
    makeAuditExportOperation({ now: () => 0, service, stateLineage: 'lineage-1' }),
    makeLifecycleStatusOperation({
      activations: LIFECYCLE_CAPABILITY_ACTIVATION,
      occupancyHeld: () => false,
      readClock: () => 'trusted',
      readEnrollment: () => 'uninitialized',
    }),
    ...lifecyclePlaceholderOperations,
  ]);
};

const publishedReference = (
  registry: ReturnType<typeof makeOperationRegistry>,
  operationId: string,
): OperationReference => {
  const operation = registry.snapshot.operations.find((entry) => entry.operationId === operationId);
  if (operation === undefined) throw new Error(`missing operation ${operationId}`);
  return OperationReferenceSchema.parse({
    contractDigest: operation.contractDigest,
    contractVersion: operation.contractVersion,
    inputDigest: operation.inputDigest,
    kind: 'operation-reference',
    operationId: operation.operationId,
    outputDigest: operation.outputDigest,
    revision: 'operation-reference.v1',
  });
};

describe('scoped discovery and enrollment status', () => {
  it('projects principal-scoped availability through the listener capabilities response', async () => {
    const registry = catalogRegistry();
    const listener = await startTlsLocalIpcTestListener({
      authenticate: (credential) =>
        credential.kind === 'non-human-credential' && credential.secret === 'human-token'
          ? humanPrincipal
          : credential.kind === 'non-human-credential' && credential.secret === 'agent-token'
            ? agentPrincipal
            : undefined,
      catalogRevision: 'catalog_2026_09_24',
      ceremony: async (request) => ({
        kind: 'ceremony-result',
        method: request.method,
        payload: request.payload,
      }),
      ceremonyMethods: CeremonyMethodSchema.options,
      describe: (operationId, principal) => {
        const described = describeScopedOperation(
          registry,
          operationId,
          principal,
          LIFECYCLE_CAPABILITY_ACTIVATION,
        );
        if (described === undefined) return undefined;
        return {
          artifact: described.published.artifact,
          availability: described.availability,
          blocker: described.blocker,
          contract: publishedReference(registry, described.operationId),
          restoringUnit: described.restoringUnit,
        };
      },
      facilities: ['describe', 'invoke'],
      invocationExecutionShape: () => undefined,
      invocationOutcome: () => ({ kind: 'succeeded' as const }),
      invoke: async () => {
        throw new Error('unused');
      },
      maximumRequestsPerWindow: 10,
      maximumWaitMs: 1000,
      operations: (principal) =>
        listScopedOperations(registry, principal, LIFECYCLE_CAPABILITY_ACTIVATION).map(
          (operation) => ({
            availability: operation.availability,
            blocker: operation.blocker,
            operationId: operation.operationId,
            restoringUnit: operation.restoringUnit,
          }),
        ),
      protocolMajor: 1,
      query: async () => {
        throw new Error('unused');
      },
      rateLimitWindowMs: 1000,
      recover: async () => {
        throw new Error('unused');
      },
      requestBytes: 2048,
      requestTimeoutMs: 2000,
      handlerDeadlineMs: 4000,
      responseBytes: 65536,
      wait: async () => {
        throw new Error('unused');
      },
    });
    try {
      const humanClient = createClientProtocolClient({
        protocolMajor: 1,
        transport: listener.transport({ kind: 'non-human-credential', secret: 'human-token' }),
      });
      const humanCapabilities = await humanClient.capabilities();
      const humanWallet = humanCapabilities.operations.find(
        (operation) => operation.operationId === 'wallet.custody',
      );
      const humanExport = humanCapabilities.operations.find(
        (operation) => operation.operationId === 'audit.export',
      );
      expect(humanWallet).toMatchObject({ availability: 'unavailable', restoringUnit: 'M7' });
      expect(humanExport).toMatchObject({ availability: 'available', restoringUnit: null });
      const humanAudit = humanCapabilities.operations.find(
        (operation) => operation.operationId === 'audit.read',
      );
      expect(humanAudit).toMatchObject({ availability: 'available', restoringUnit: null });
      expect(JSON.stringify(humanCapabilities)).not.toContain('stateDirectory');
      const described = await humanClient.describe(OperationIdSchema.parse('wallet.custody'));
      expect(described).toMatchObject({
        availability: 'unavailable',
        kind: 'operation-described',
        restoringUnit: 'M7',
      });
      const agentListener = await startTlsLocalIpcTestListener({
        authenticate: () => agentPrincipal,
        catalogRevision: 'catalog_2026_09_24',
        ceremony: async (request) => ({
          kind: 'ceremony-result',
          method: request.method,
          payload: request.payload,
        }),
        ceremonyMethods: [],
        describe: () => undefined,
        facilities: ['describe'],
        invocationExecutionShape: () => undefined,
        invocationOutcome: () => ({ kind: 'succeeded' as const }),
        invoke: async () => {
          throw new Error('unused');
        },
        maximumRequestsPerWindow: 10,
        maximumWaitMs: 1000,
        operations: (principal) =>
          listScopedOperations(registry, principal, LIFECYCLE_CAPABILITY_ACTIVATION).map(
            (operation) => ({
              availability: operation.availability,
              blocker: operation.blocker,
              operationId: operation.operationId,
              restoringUnit: operation.restoringUnit,
            }),
          ),
        protocolMajor: 1,
        query: async () => {
          throw new Error('unused');
        },
        rateLimitWindowMs: 1000,
        recover: async () => {
          throw new Error('unused');
        },
        requestBytes: 2048,
        requestTimeoutMs: 2000,
        handlerDeadlineMs: 4000,
        responseBytes: 65536,
        wait: async () => {
          throw new Error('unused');
        },
      });
      try {
        const agentClient = createClientProtocolClient({
          protocolMajor: 1,
          transport: agentListener.transport({
            kind: 'non-human-credential',
            secret: 'agent-token',
          }),
        });
        const agentCapabilities = await agentClient.capabilities();
        const agentIds = agentCapabilities.operations.map((operation) => operation.operationId);
        expect(agentIds).toContain('audit.read');
        const agentAudit = agentCapabilities.operations.find(
          (operation) => operation.operationId === 'audit.read',
        );
        expect(agentAudit).toMatchObject({ availability: 'limited' });
        expect(agentIds).not.toContain('audit.export');
        expect(agentIds).not.toContain('wallet.custody');
        expect(agentIds).not.toContain('connector.sync');
      } finally {
        await agentListener.close();
      }
    } finally {
      await listener.close();
    }
  });

  it('reports initialized only after the identity enrollment commit', async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'stendar-enrollment-'));
    directories.push(directory);
    const database = new Database(path.join(directory, 'identity.sqlite'));
    try {
      for (const definition of [
        ...LIFECYCLE_PERSISTENCE_DEFINITIONS,
        ...IDENTITY_PERSISTENCE_DEFINITIONS,
        ...ENROLLMENT_PERSISTENCE_DEFINITIONS,
      ]) {
        database.exec(definition.createStatement);
      }
      const access = {
        execute: (_context: TransactionContext, sql: string, parameters?: readonly unknown[]) => {
          database.prepare(sql).run(...(parameters ?? []));
        },
        queryRows: (context: TransactionContext, sql: string, parameters?: readonly unknown[]) =>
          new StoredRows(
            context,
            database.prepare(sql).all(...(parameters ?? [])) as readonly Readonly<
              Record<string, unknown>
            >[],
          ),
        queryValue: (context: TransactionContext, sql: string, parameters?: readonly unknown[]) =>
          new StoredRow(
            context,
            (database.prepare(sql).get(...(parameters ?? [])) ?? {}) as Readonly<
              Record<string, unknown>
            >,
          ),
      };
      const readEnrollment = () => readEnrollmentState(transactionContext({}), access).kind;
      const registry = makeOperationRegistry([
        makeLifecycleStatusOperation({
          activations: LIFECYCLE_CAPABILITY_ACTIVATION,
          occupancyHeld: () => true,
          readClock: () => 'trusted',
          readEnrollment,
        }),
      ]);
      const dispatcher = makeOperationDispatcher({
        capabilityActivations: LIFECYCLE_CAPABILITY_ACTIVATION,
        disclosureProfiles: { 'lifecycle.status.summary': (output) => output },
        registry,
      });
      const operation: OperationReference = publishedReference(registry, 'lifecycle.status');
      const before = await Effect.runPromise(
        dispatcher.dispatch({
          input: {},
          operation,
          principal: humanPrincipal,
          trace: TraceCorrelationSchema.parse({
            kind: 'trace-correlation',
            requestId: 'request_01',
            revision: 'trace-correlation.v1',
            traceId: 'trace_01',
          }),
        }),
      );
      expect(before).toMatchObject({ output: { enrollment: 'uninitialized' } });
      commitEnrollmentHuman(transactionContext({}), {
        access,
        human: {
          createdAt: '2026-09-24T00:00:00.000Z',
          displayName: 'Ada',
          id: humanId('human-1'),
        },
      });
      const after = await Effect.runPromise(
        dispatcher.dispatch({
          input: {},
          operation,
          principal: humanPrincipal,
          trace: TraceCorrelationSchema.parse({
            kind: 'trace-correlation',
            requestId: 'request_02',
            revision: 'trace-correlation.v1',
            traceId: 'trace_02',
          }),
        }),
      );
      expect(after).toMatchObject({ output: { enrollment: 'initialized' } });
    } finally {
      database.close();
    }
  });
});
