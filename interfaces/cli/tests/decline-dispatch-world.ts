import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import {
  AUDIT_PERSISTENCE_DEFINITIONS,
  appendAuditRecord,
  makeAuditPersistence,
} from '@stendar/control/audit/assembly';
import type { ConnectorDefinition } from '@stendar/control/connectors';
import type { OperationDefinition } from '@stendar/control/contracts';
import {
  makeOperationDispatcher,
  makeOperationRegistry,
} from '@stendar/control/contracts/assembly';
import {
  OperationIdSchema,
  OperationReferenceSchema,
  TraceCorrelationSchema,
  VerifiedPrincipalContextSchema,
  type VerifiedPrincipalContext,
} from '@stendar/control/contracts/domain-envelopes';
import {
  CONNECTIONS_PERSISTENCE_DEFINITIONS,
  createEnrollmentRequestOperations,
  makeEnrollmentClaims,
  makeEnrollmentRequests,
  type ConnectionsPersistenceAccess,
  type EnrollmentRequests,
} from '@stendar/connections/assembly';
import { EnrollmentRequestSchema, type EnrollmentRequest } from '@stendar/connections';
import { openSqliteTestDatabase } from '../../../control/tests/support/sqlite-test-database.js';
import { ownerDecidesEveryGrant } from '../../../control/tests/support/owner-decision.js';

const workspaceId = 'default';
const requestScope = 'connections:request';
const requestsTable = 'stendar_connections_enrollment_requests';
const declinedEvent = 'connections.enrollment-request.declined';
const startMilliseconds = Date.parse('2026-11-07T10:00:00.000Z');

export const declineOperationId = 'connections.enrollment-request.decline';

const human = VerifiedPrincipalContextSchema.parse({
  kind: 'human-session',
  humanId: 'human-1',
  authenticator: { methodClass: 'secret-knowledge', strength: 'single-factor' },
  runtimeInstanceId: 'runtime-1',
  sessionId: 'session-1',
  authenticatedAt: '2026-11-07T09:59:00.000Z',
  authorityEpoch: 1,
  workspaceId,
  scopes: [requestScope],
});

const agent = VerifiedPrincipalContextSchema.parse({
  kind: 'non-human-credential',
  principalId: 'agent-a',
  principalKind: 'agent',
  credentialId: 'credential-agent-a',
  expiresAt: '2026-12-07T10:00:00.000Z',
  revocationVersion: 1,
  workspaceId,
  scopes: [requestScope],
});

const exampleDefinition: ConnectorDefinition = {
  connectorId: 'example-exchange',
  revision: 1,
  displayName: 'Example exchange',
  rails: [
    {
      rail: 'live_rail',
      hosts: [
        { host: 'api.example.test', pathPrefix: '/v1', role: 'brokerage', credentials: 'allowed' },
      ],
      credentialSlots: [{ slot: 'api_key', kind: 'ecdsa_p256_signing_key' }],
    },
  ],
  enrollmentVerification: { procedureId: 'key_permissions' },
  observationCapabilities: ['balance_snapshot'],
  liveCapabilityEvidence: [],
};

export interface DeclineDispatch {
  readonly createRequest: (key: string) => Promise<EnrollmentRequest>;
  readonly invoke: (operationId: string, input: unknown) => Promise<unknown>;
  readonly persisted: (requestId: string) => Promise<EnrollmentRequest | null>;
  readonly declineEvents: () => Promise<number>;
  readonly requestUpdates: () => number;
  readonly declineSubmissions: () => readonly DeclineSubmission[];
}

interface DeclineSubmission {
  readonly idempotencyKey: unknown;
  readonly callerRequestId: unknown;
  readonly requestId: unknown;
}

const invokeAs =
  (
    dispatch: ReturnType<typeof makeOperationDispatcher>,
    registry: ReturnType<typeof makeOperationRegistry>,
  ) =>
  async (principal: VerifiedPrincipalContext, operationId: string, input: unknown) => {
    const contract = registry.describe(OperationIdSchema.parse(operationId));
    if (contract === undefined) throw new Error(`unregistered operation ${operationId}`);
    const result = await Effect.runPromise(
      dispatch.dispatch({
        principal,
        operation: OperationReferenceSchema.parse({
          revision: 'operation-reference.v1',
          kind: 'operation-reference',
          operationId: contract.operationId,
          contractVersion: contract.contractVersion,
          inputDigest: contract.inputDigest,
          outputDigest: contract.outputDigest,
          contractDigest: contract.contractDigest,
        }),
        input,
        trace: TraceCorrelationSchema.parse({
          revision: 'trace-correlation.v1',
          kind: 'trace-correlation',
          traceId: 'trace-decline',
          requestId: 'request-decline',
        }),
      }),
    );
    return result.kind === 'normalized-result' ? result.output : result;
  };

export const withDeclineDispatch = async <A>(
  body: (dispatch: DeclineDispatch) => Promise<A>,
  options: { readonly requests?: (real: EnrollmentRequests) => EnrollmentRequests } = {},
): Promise<A> => {
  const directory = mkdtempSync(join(tmpdir(), 'stendar-cli-decline-dispatch-'));
  try {
    return await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const resource = yield* openSqliteTestDatabase(join(directory, 'product.sqlite'));
          let requestUpdates = 0;
          const declineSubmissions: DeclineSubmission[] = [];
          const access: ConnectionsPersistenceAccess = {
            queryRows: (context, sql, parameters) =>
              resource.readTransaction(context).queryRows(sql, parameters),
            execute: (context, sql, parameters) => {
              if (sql.startsWith(`UPDATE ${requestsTable} `)) requestUpdates += 1;
              resource.writeTransaction(context).execute(sql, parameters);
            },
          };
          yield* resource.write((context) =>
            Effect.sync(() => {
              for (const definition of [
                ...CONNECTIONS_PERSISTENCE_DEFINITIONS,
                ...AUDIT_PERSISTENCE_DEFINITIONS,
              ]) {
                access.execute(context, definition.createStatement);
              }
            }),
          );
          const audit = makeAuditPersistence({ resource, access });
          const trustedTime = () =>
            Effect.succeed({
              kind: 'trusted' as const,
              nowMilliseconds: startMilliseconds,
              recordedAt: new Date(startMilliseconds).toISOString(),
            });
          const appendAudit = (
            context: Parameters<typeof appendAuditRecord>[0],
            record: Parameters<typeof appendAuditRecord>[1]['record'],
          ) => {
            appendAuditRecord(context, { persistence: audit, record });
          };
          const requests = makeEnrollmentRequests({
            resource,
            access,
            trustedTime,
            appendAudit,
            lineageRails: ['live_rail'],
            definitions: [exampleDefinition],
          });
          const published = new Map<string, string>();
          const operations = createEnrollmentRequestOperations({
            requests: options.requests?.(requests) ?? requests,
            claims: makeEnrollmentClaims({
              resource,
              access,
              trustedTime,
              appendAudit,
              admissionEpoch: 1,
            }),
            contractDigest: (operationId) => {
              const digest = published.get(operationId);
              if (digest === undefined) throw new Error(`unpublished contract ${operationId}`);
              return digest;
            },
            now: () => startMilliseconds,
          }) as readonly OperationDefinition[];
          const registry = makeOperationRegistry(operations, {
            mintCatalogRevision: () => 'catalog_cli_decline',
          });
          for (const entry of registry.snapshot.operations) {
            published.set(entry.operationId, entry.contractDigest);
          }
          const invoke = invokeAs(
            makeOperationDispatcher({
              grantAuthorization: ownerDecidesEveryGrant,
              registry,
              disclosureProfiles: Object.fromEntries(
                operations.map((definition) => [
                  definition.contract.access.disclosureProfile,
                  (output: unknown) => output,
                ]),
              ),
            }),
            registry,
          );
          return yield* Effect.promise(() =>
            body({
              createRequest: async (key) => {
                const created = await invoke(agent, 'connections.enrollment-request.create', {
                  idempotencyKey: key,
                  callerRequestId: `call-${key}`,
                  kind: 'new_connection',
                  connectorId: exampleDefinition.connectorId,
                  rail: 'live_rail',
                });
                const request =
                  typeof created === 'object' && created !== null && 'request' in created
                    ? created.request
                    : undefined;
                return EnrollmentRequestSchema.parse(request);
              },
              invoke: (operationId, input) => {
                if (operationId === declineOperationId) {
                  const fields: Readonly<Record<string, unknown>> =
                    typeof input === 'object' && input !== null ? { ...input } : {};
                  declineSubmissions.push({
                    idempotencyKey: fields.idempotencyKey,
                    callerRequestId: fields.callerRequestId,
                    requestId: fields.requestId,
                  });
                }
                return invoke(human, operationId, input);
              },
              persisted: (requestId) =>
                Effect.runPromise(
                  requests.read({
                    principal: {
                      kind: 'human',
                      humanId: 'human-1',
                      sessionId: 'session-1',
                      workspaceId,
                    },
                    requestId,
                  }),
                ),
              declineEvents: async () =>
                (await Effect.runPromise(audit.readChain({ afterOrdinal: 0, limit: 100 }))).filter(
                  (record) => record.eventType === declinedEvent,
                ).length,
              requestUpdates: () => requestUpdates,
              declineSubmissions: () => [...declineSubmissions],
            }),
          );
        }),
      ),
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
};
