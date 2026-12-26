import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import {
  appendAuditRecord,
  makeAuditPersistence,
  AUDIT_PERSISTENCE_DEFINITIONS,
} from '@stendar/control/audit/assembly';
import {
  grantId,
  ROUTE_REPLACE_OPERATION,
  routeMutationMaterial,
  type RouteMutation,
  type RouteSelector,
} from '@stendar/control/authority';
import {
  AUTHORITY_PERSISTENCE_DEFINITIONS,
  commitInitialRoutingGrant,
  createAuthorityOwner,
  runRouteChange,
  type AuthorityPersistenceAccess,
} from '@stendar/control/authority/assembly';
import {
  CONTROL_CHANGE_TERMS_DIGEST_PERSISTENCE_DEFINITIONS,
  CONTROL_CHANGE_V2_PERSISTENCE_DEFINITIONS,
  createControlChangeOwner,
} from '@stendar/control/authority/control-changes/assembly';
import {
  ISSUANCE_SECRET_REVEAL_OPERATION,
  type ControlChangeRequest,
} from '@stendar/control/authority/control-changes';
import {
  CONTROL_CHANGE_DECIDE_OPERATION,
  decisionChallengeMaterial,
} from '@stendar/control/authority/decisions';
import { createDecisionOwner, discardSecret } from '@stendar/control/authority/decisions/assembly';
import {
  ISSUANCE_SECRET_REVEALED_EVENT,
  ISSUANCE_SECRET_REVEAL_WINDOW_MILLISECONDS,
  makeAuthorityOperationComposition,
} from '@stendar/control/authority/operations';
import { canonicalJsonBytes } from '@stendar/control/contracts';
import {
  HumanSessionPrincipalContextSchema,
  NonHumanCredentialPrincipalContextSchema,
  OperationIdSchema,
  OperationReferenceSchema,
  RecordVersionSchema,
  TraceCorrelationSchema,
  type InvocationDispatchResult,
  type VerifiedPrincipalContext,
} from '@stendar/control/contracts/domain-envelopes';
import { humanId } from '@stendar/control/identity';
import {
  IDENTITY_PERSISTENCE_DEFINITIONS,
  createIdentityOwner,
} from '@stendar/control/identity/assembly';
import {
  CREDENTIAL_OS_ACCOUNT_PERSISTENCE_DEFINITIONS,
  CREDENTIAL_PERSISTENCE_DEFINITIONS,
  createCredentialOwner,
  type ListedCredentials,
  type RevealedCredentialSecret,
} from '@stendar/control/identity/credentials/assembly';
import {
  AUTHENTICATION_SETTINGS_PERSISTENCE_DEFINITION,
  CHALLENGE_BEGIN_METHOD,
  SESSION_END_METHOD,
  acquireHumanSessions,
  authenticationChallengeSigningBytes,
  decisionChallengeSigningBytes,
  sessionProofSigningBytes,
  type HumanSession,
  type HumanSessionService,
  type SessionProof,
} from '@stendar/control/identity/sessions/assembly';
import { acquireAuthenticationAdmissionController } from '@stendar/control/identity/throttle/assembly';
import {
  monotonicEpoch,
  type PassphraseDerivationResource,
  type TrustedClockResource,
} from '@stendar/control/resources';
import { openSqliteTestDatabase } from './support/sqlite-test-database.js';
import { commitEnrolledPassphrase } from './support/enrolled-passphrase.js';
import { matching } from '../../tests/matchers.js';
import { noActiveGrants } from './support/control-change-no-active-grants.js';
import {
  ownerDecidesEveryGrant,
  recordFixtureOwner,
  ownerGrant,
} from './support/owner-decision.js';
import { withClockCheckpoint } from '../../tests/fixtures/clock-checkpoint-access.js';

const directories: string[] = [];
const secret = 'abcdefghijklmno';
const start = Date.UTC(2026, 8, 23);
const runtime = 'runtime-control-change';
const enrolledHuman = humanId('human-1');

const agent = NonHumanCredentialPrincipalContextSchema.parse({
  kind: 'non-human-credential',
  principalId: 'agent-1',
  principalKind: 'agent',
  credentialId: 'credential-agent-1',
  expiresAt: '2027-01-01T00:00:00.000Z',
  revocationVersion: 1,
  workspaceId: 'default',
  scopes: ['credentials.issue'],
});

const otherHuman = HumanSessionPrincipalContextSchema.parse({
  kind: 'human-session',
  humanId: 'human-3',
  authenticator: { methodClass: 'secret-knowledge', strength: 'single-factor' },
  runtimeInstanceId: runtime,
  sessionId: 'session-other',
  authenticatedAt: '2026-09-23T00:00:00.000Z',
  authorityEpoch: 1,
  workspaceId: 'default',
  scopes: ['approval_routing:manage'],
});

const issueProposal = {
  kind: 'issue_credential' as const,
  principalKind: 'agent' as const,
  displayName: 'Reader',
  scopes: ['books.read'],
  expiresAt: '2027-01-01T00:00:00.000Z',
};

const { expiresAt: _requestedExpiry, ...defaultLifetimeProposal } = issueProposal;

const rawPublicKey = (publicKey: KeyObject): Uint8Array => {
  const der = publicKey.export({ format: 'der', type: 'spki' });
  return new Uint8Array(der.subarray(der.length - 32));
};

const signBytes = (message: Uint8Array, privateKey: KeyObject): Uint8Array =>
  new Uint8Array(sign(null, Buffer.from(message), privateKey));

const payloadDigest = (payload: Uint8Array): string =>
  createHash('sha256').update(payload).digest('hex');

const encode = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64url');

const proofFor = (input: {
  readonly privateKey: KeyObject;
  readonly session: HumanSession;
  readonly payload: Uint8Array;
  readonly requestId: string;
  readonly methodId?: string;
}): SessionProof => {
  const fields = {
    runtimeInstanceId: input.session.runtimeInstanceId,
    sessionId: input.session.sessionId,
    use: { kind: 'method' as const, methodId: input.methodId ?? CHALLENGE_BEGIN_METHOD },
    payloadDigest: payloadDigest(input.payload),
    requestId: input.requestId,
    clientTimestamp: '2026-09-23T00:00:00.000Z',
  };
  return { ...fields, signature: signBytes(sessionProofSigningBytes(fields), input.privateKey) };
};

interface RequestView {
  readonly id: string;
  readonly state: string;
  readonly recordVersion: number;
  readonly revisionDigest: string;
  readonly decisionEpoch: number;
  readonly assignment: {
    readonly version: number;
    readonly humanAuthorityEpoch: number;
  } | null;
}

interface Harness {
  readonly databasePath: string;
  readonly composition: ReturnType<typeof makeAuthorityOperationComposition>;
  readonly sessions: HumanSessionService;
  readonly session: HumanSession;
  readonly privateKey: KeyObject;
  readonly human: VerifiedPrincipalContext;
  readonly clock: {
    readonly setStatus: (status: 'trusted' | 'clock_uncertain') => void;
    readonly setMonotonic: (milliseconds: number) => void;
    readonly setWall: (milliseconds: number) => void;
  };
  readonly failAudit: { current: boolean };
  readonly failIssuanceAudit: { current: boolean };
  readonly failMonotonicNow: { current: boolean };
  readonly duringMonotonicNow: { current: (() => Promise<void>) | undefined };
  readonly afterIssuanceAudit: { current: (() => Promise<void>) | undefined };
  readonly issuedSecret: {
    current: ((credentialId: string) => RevealedCredentialSecret) | undefined;
  };
  readonly issuanceAudits: {
    readonly recordedAt: string;
    readonly eventType: string;
    readonly evidence: unknown;
  }[];
  readonly nextRequestId: () => string;
  readonly listCredentials: () => Promise<ListedCredentials>;
}

const recordOf = (value: unknown): Record<string, unknown> => {
  if (typeof value !== 'object' || value === null) throw new Error('expected object output');
  return value as Record<string, unknown>;
};

const normalized = (result: InvocationDispatchResult): Record<string, unknown> => {
  expect(result.kind).toBe('normalized-result');
  if (result.kind !== 'normalized-result') throw new Error('expected normalized result');
  return recordOf(result.output);
};

const requestView = (value: unknown): RequestView => {
  const request = recordOf(value);
  const assignment = request.assignment;
  if (typeof request.id !== 'string' || typeof request.revisionDigest !== 'string') {
    throw new Error('expected control-change request view');
  }
  if (typeof request.recordVersion !== 'number' || typeof request.state !== 'string') {
    throw new Error('expected control-change request view');
  }
  if (typeof request.decisionEpoch !== 'number') throw new Error('expected decision epoch');
  if (assignment !== null && (typeof assignment !== 'object' || !('version' in assignment))) {
    throw new Error('expected assignment');
  }
  const assigned =
    assignment === null
      ? null
      : {
          version: Number(recordOf(assignment).version),
          humanAuthorityEpoch: Number(recordOf(assignment).humanAuthorityEpoch),
        };
  return {
    id: request.id,
    state: request.state,
    recordVersion: request.recordVersion,
    revisionDigest: request.revisionDigest,
    decisionEpoch: request.decisionEpoch,
    assignment: assigned,
  };
};

let traceNumber = 0;

const invoke = (
  harness: Harness,
  principal: VerifiedPrincipalContext,
  operationId: string,
  input: unknown,
  contractVersion?: number,
): Promise<InvocationDispatchResult> => {
  const published = harness.composition.registry.describe(OperationIdSchema.parse(operationId));
  if (published === undefined) throw new Error(`missing operation ${operationId}`);
  traceNumber += 1;
  const trace = TraceCorrelationSchema.parse({
    revision: 'trace-correlation.v1',
    kind: 'trace-correlation',
    traceId: `trace-authority-${traceNumber}`,
    requestId: `request-authority-${traceNumber}`,
  });
  return Effect.runPromise(
    harness.composition.dispatcher.dispatch({
      principal,
      operation: OperationReferenceSchema.parse({
        revision: 'operation-reference.v1',
        kind: 'operation-reference',
        operationId: published.operationId,
        contractVersion: contractVersion ?? published.contractVersion,
        inputDigest: published.inputDigest,
        outputDigest: published.outputDigest,
        contractDigest: published.contractDigest,
      }),
      input,
      trace,
    }),
  );
};

const withOperations = async <A>(
  run: (harness: Harness) => Promise<A>,
  existingPath?: string,
): Promise<A> => {
  const fresh = existingPath === undefined;
  const directory = fresh ? mkdtempSync(join(tmpdir(), 'stendar-authority-ops-')) : undefined;
  if (directory !== undefined) directories.push(directory);
  const databasePath = existingPath ?? join(directory ?? '', 'product.sqlite');
  let wall = start;
  let monotonic = start;
  let status: 'trusted' | 'clock_uncertain' = 'trusted';
  const clock = {
    monotonicEpoch: () => Effect.succeed(monotonicEpoch('authority-ops-epoch')),
    monotonicNow: () => Effect.succeed(monotonic),
    wallClockNow: () => Effect.succeed(wall),
    withCheckpoint(observe) {
      return observe(() => this.readCheckpoint());
    },
    readCheckpoint: () =>
      Effect.succeed({
        wallClockMilliseconds: wall,
        monotonicMilliseconds: monotonic,
        monotonicEpoch: monotonicEpoch('authority-ops-epoch'),
        status,
        lastTrustedWallClockMilliseconds: wall,
      }),
  } satisfies TrustedClockResource;
  const derivation: PassphraseDerivationResource = {
    derive: ({ normalizedSecret, salt }) =>
      Effect.succeed({
        kind: 'derived',
        verifier: new Uint8Array(
          createHash('sha256').update(normalizedSecret).update(salt).digest(),
        ),
      }),
  };
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const resource = yield* openSqliteTestDatabase(databasePath, 2_000);
        const access: AuthorityPersistenceAccess = withClockCheckpoint(clock, {
          queryRows: (context, sql, parameters) =>
            resource.readTransaction(context).queryRows(sql, parameters),
          execute: (context, sql, parameters) =>
            resource.writeTransaction(context).execute(sql, parameters),
        });
        const admission = yield* acquireAuthenticationAdmissionController();
        if (fresh) {
          yield* resource.write((context) =>
            Effect.sync(() => {
              for (const definition of [
                ...IDENTITY_PERSISTENCE_DEFINITIONS,
                AUTHENTICATION_SETTINGS_PERSISTENCE_DEFINITION,
                ...AUTHORITY_PERSISTENCE_DEFINITIONS,
                ...CREDENTIAL_PERSISTENCE_DEFINITIONS,
                ...CREDENTIAL_OS_ACCOUNT_PERSISTENCE_DEFINITIONS,
                ...AUDIT_PERSISTENCE_DEFINITIONS,
                ...CONTROL_CHANGE_V2_PERSISTENCE_DEFINITIONS,
                ...CONTROL_CHANGE_TERMS_DIGEST_PERSISTENCE_DEFINITIONS,
              ]) {
                resource.writeTransaction(context).execute(definition.createStatement);
              }
              resource
                .writeTransaction(context)
                .execute(
                  "INSERT INTO stendar_identity_humans (id, display_name, authority_state, authority_epoch, created_at) VALUES ('human-1', 'Avery', 'active', 1, '2026-09-23T00:00:00.000Z')",
                );
              resource
                .writeTransaction(context)
                .execute(
                  "INSERT INTO stendar_identity_workspaces (id, state) VALUES ('default', 'open')",
                );
              resource
                .writeTransaction(context)
                .execute(
                  "INSERT INTO stendar_identity_memberships (workspace_id, human_id) VALUES ('default', 'human-1')",
                );
              recordFixtureOwner(context, { access, ownerId: enrolledHuman });
              resource
                .writeTransaction(context)
                .execute(
                  "INSERT INTO stendar_identity_non_human_principals (id, kind, display_name, deciding_human_id, decision_reference, created_at, revocation_version, workspace_id) VALUES ('agent-1', 'agent', 'Ledger bot', 'human-1', 'decision-agent-1', '2026-09-23T00:00:00.000Z', 1, 'default')",
                );
              for (const [id, displayName] of [
                ['agent-blank-name', '   '],
                ['agent-long-name', 'n'.repeat(257)],
              ]) {
                resource
                  .writeTransaction(context)
                  .execute(
                    "INSERT INTO stendar_identity_non_human_principals (id, kind, display_name, deciding_human_id, decision_reference, created_at, revocation_version, workspace_id) VALUES (?, 'agent', ?, 'human-1', ?, '2026-09-23T00:00:00.000Z', 1, 'default')",
                    [id, displayName, `decision-${id}`],
                  );
              }
            }),
          );
        }
        const identity = createIdentityOwner({ resource, access, derivation, clock, admission });
        const { privateKey, publicKey } = generateKeyPairSync('ed25519');
        if (fresh) {
          yield* commitEnrolledPassphrase({
            resource,
            access,
            derivation,
            humanId: enrolledHuman,
            secret,
          });
          yield* resource.write((context) =>
            Effect.sync(() => {
              commitInitialRoutingGrant(context, {
                access,
                grantId: grantId('grant-initial'),
                humanId: enrolledHuman,
              });
            }),
          );
        }
        const sessions: HumanSessionService = yield* acquireHumanSessions({
          resource,
          access,
          verifyPassphrase: identity.verifyPassphrase,
          clock,
          admissionEpoch: { epoch: 1, instanceId: runtime },
          permittedScopes: ['audit:read', 'audit:verify'],
          appendAudit: () => {
            throw new Error('this harness never changes the session lifetime');
          },
        });
        const begun = yield* sessions.beginAuthentication({
          humanId: enrolledHuman,
          clientPublicKey: rawPublicKey(publicKey),
        });
        if (begun.kind !== 'challenge')
          throw new Error(`expected authentication ${JSON.stringify(begun)}`);
        const authenticated = yield* sessions.completeAuthentication({
          challengeId: begun.challengeId,
          passphrase: secret,
          signature: signBytes(
            authenticationChallengeSigningBytes({
              challengeId: begun.challengeId,
              challenge: begun.challenge,
              humanId: 'human-1',
              admissionEpoch: 1,
              runtimeInstanceId: runtime,
            }),
            privateKey,
          ),
        });
        if (authenticated.kind !== 'authenticated') {
          throw new Error(`expected session ${JSON.stringify(authenticated)}`);
        }
        const session = authenticated.session;
        const persistence = makeAuditPersistence({ resource, access });
        const failAudit = { current: false };
        const failIssuanceAudit = { current: false };
        const failMonotonicNow = { current: false };
        const duringMonotonicNow: { current: (() => Promise<void>) | undefined } = {
          current: undefined,
        };
        const afterIssuanceAudit: { current: (() => Promise<void>) | undefined } = {
          current: undefined,
        };
        const issuedSecret: Harness['issuedSecret'] = { current: undefined };
        const issuanceAudits: Harness['issuanceAudits'] = [];
        const append = (
          context: Parameters<typeof appendAuditRecord>[0],
          record: Parameters<typeof appendAuditRecord>[1]['record'],
        ) => {
          if (failAudit.current && record.eventType === 'authority.control-change.create') {
            throw new Error('audit failed');
          }
          appendAuditRecord(context, { persistence, record });
        };
        const controlChanges = createControlChangeOwner({
          activeGrants: noActiveGrants,
          proposalCompleters: {},
          resource,
          access,
          clock,
          runtimeInstanceId: runtime,
          appendAudit: append,
        });
        const credentials = createCredentialOwner({
          access,
          scopes: ['books.read', 'books.write'],
        });
        const decisions = createDecisionOwner({
          activeGrants: noActiveGrants,
          resource,
          sessions,
          access,
          credentials,
          clock,
          runtimeInstanceId: runtime,
          appendAudit: append,
        });
        const authority = createAuthorityOwner({ resource, access });
        const composition = makeAuthorityOperationComposition({
          grantAuthorization: ownerDecidesEveryGrant,
          controlChanges,
          decisions: {
            ...decisions,
            decide: (request) =>
              Effect.map(decisions.decide(request), (result) => {
                const issue = issuedSecret.current;
                if (
                  issue === undefined ||
                  result.kind !== 'decided' ||
                  result.secret === null ||
                  result.credentialId === null
                ) {
                  return result;
                }
                discardSecret(result.secret);
                return { ...result, secret: issue(result.credentialId) };
              }),
          },
          authority,
          sessions,
          access,
          appendRouteAudit: (context, record) => {
            appendAuditRecord(context, { persistence, record });
          },
          clock: {
            ...clock,
            monotonicNow: () =>
              Effect.promise(async () => {
                if (failMonotonicNow.current) {
                  failMonotonicNow.current = false;
                  throw new Error('monotonic clock failed');
                }
                if (duringMonotonicNow.current !== undefined) {
                  const run = duringMonotonicNow.current;
                  duringMonotonicNow.current = undefined;
                  await run();
                }
                return monotonic;
              }),
          },
          appendIssuanceAudit: async (record) => {
            if (failIssuanceAudit.current) throw new Error('issuance audit failed');
            issuanceAudits.push({
              recordedAt: record.recordedAt,
              eventType: record.eventType,
              evidence: record.evidence,
            });
            await Effect.runPromise(
              resource.write((context) =>
                Effect.sync(() => {
                  appendAuditRecord(context, { persistence, record });
                }),
              ),
            );
            if (afterIssuanceAudit.current !== undefined) await afterIssuanceAudit.current();
          },
        });
        let requestNumber = 0;
        if (fresh) {
          const installRoute = async (selector: RouteSelector) => {
            const mutation: RouteMutation = {
              operation: ROUTE_REPLACE_OPERATION,
              selector,
              expectedRevision: null,
              primaryHumanId: 'human-1',
              fallback: { kind: 'none' },
            };
            const material = routeMutationMaterial(mutation);
            if (!('digest0' in material)) throw new Error('expected route material');
            requestNumber += 1;
            const payload = canonicalJsonBytes({
              materialVersions: material,
              operation: mutation.operation,
            });
            const proof = proofFor({
              privateKey,
              session,
              payload,
              requestId: `route-${requestNumber}`,
            });
            const challenge = await Effect.runPromise(
              sessions.beginChallenge({
                proof,
                payload,
                operation: mutation.operation,
                materialVersions: material,
              }),
            );
            if (challenge.kind !== 'challenge') {
              throw new Error(`expected route challenge ${JSON.stringify(challenge)}`);
            }
            const signature = signBytes(
              decisionChallengeSigningBytes({
                challengeId: challenge.challengeId,
                challenge: challenge.challenge,
                operation: mutation.operation,
                materialVersions: material,
                humanId: session.humanId,
                admissionEpoch: session.admissionEpoch,
                runtimeInstanceId: session.runtimeInstanceId,
              }),
              privateKey,
            );
            const replaced = await Effect.runPromise(
              runRouteChange({
                grant: ownerGrant('human-1', 'fixture.grant'),
                routeTransaction: sessions.resource,
                access,
                mutation,
                challenge: {
                  challengeId: challenge.challengeId,
                  humanId: session.humanId,
                  operation: mutation.operation,
                  materialVersions: material,
                },
                consumeChallenge: (context, evidence) =>
                  sessions.consumeDecisionChallenge(context, {
                    challengeId: evidence.challengeId,
                    signature,
                    operation: evidence.operation,
                    materialVersions: evidence.materialVersions,
                    humanId: evidence.humanId,
                    sessionId: session.sessionId,
                    callerClock: 'transaction-only',
                  }),
                appendAudit: (context, record) => {
                  appendAuditRecord(context, { persistence, record });
                },
              }),
            );
            if (replaced.kind !== 'replaced') {
              throw new Error(`route was not replaced ${JSON.stringify(replaced)}`);
            }
          };
          yield* Effect.promise(() =>
            installRoute({ kind: 'control_change_category', category: 'integration_access' }),
          );
        }
        const human = HumanSessionPrincipalContextSchema.parse({
          kind: 'human-session',
          humanId: 'human-1',
          authenticator: { methodClass: 'secret-knowledge', strength: 'single-factor' },
          runtimeInstanceId: runtime,
          sessionId: session.sessionId,
          authenticatedAt: session.authenticatedAt,
          authorityEpoch: session.authorityEpoch,
          workspaceId: 'default',
          scopes: [...session.scopes],
        });
        return yield* Effect.promise(() =>
          run({
            databasePath,
            composition,
            sessions,
            session,
            privateKey,
            human,
            clock: {
              setStatus: (next) => {
                status = next;
              },
              setMonotonic: (milliseconds) => {
                monotonic = milliseconds;
              },
              setWall: (milliseconds) => {
                wall = milliseconds;
              },
            },
            failAudit,
            failIssuanceAudit,
            failMonotonicNow,
            duringMonotonicNow,
            afterIssuanceAudit,
            issuedSecret,
            issuanceAudits,
            nextRequestId: () => {
              requestNumber += 1;
              return `authority-ops-${requestNumber}`;
            },
            listCredentials: () =>
              Effect.runPromise(
                resource.read((context) =>
                  Effect.sync(() =>
                    credentials.listCredentials(context, {
                      kind: 'human',
                      humanId: enrolledHuman,
                    }),
                  ),
                ),
              ),
          }),
        );
      }),
    ),
  );
};

const secretShapedIssue = (path: readonly (string | number)[]) => ({
  revision: 'field-issue.v1',
  kind: 'field-issue',
  path,
  code: 'SECRET_MATERIAL_SHAPED',
  message: 'value looks like a credential, key, or recovery code',
});

const secretShapedRejection = (path: readonly (string | number)[]) => ({
  kind: 'rejected',
  reason: 'invalid-request',
  fieldIssues: [secretShapedIssue(path)],
});

const createBody = (
  idempotencyKey: string,
  proposal: {
    readonly kind: 'issue_credential';
    readonly principalKind: 'agent' | 'automation';
    readonly displayName: string;
    readonly scopes: readonly string[];
    readonly expiresAt?: string;
  } = issueProposal,
) => ({
  idempotencyKey,
  callerRequestId: `caller-${idempotencyKey}`,
  proposal,
});

const createdRequest = async (
  harness: Harness,
  idempotencyKey: string,
  proposal: {
    readonly kind: 'issue_credential';
    readonly principalKind: 'agent' | 'automation';
    readonly displayName: string;
    readonly scopes: readonly string[];
    readonly expiresAt?: string;
  } = issueProposal,
) => {
  const output = normalized(
    await invoke(
      harness,
      agent,
      'authority.control-change.create',
      createBody(idempotencyKey, proposal),
    ),
  );
  expect(output.kind).toBe('accepted');
  const request = requestView(output.request);
  const record = recordOf(output.record);
  const version = recordOf(output.version);
  expect(record.recordType).toBe('authority.control-change-request');
  expect(record.recordId).toBe(request.id);
  expect(version.value).toBe(1);
  expect(request.state).toBe('pending');
  expect(request.recordVersion).toBe(1);
  return { output, request, record, version };
};

const materialFor = (request: RequestView) => {
  if (request.assignment === null) throw new Error('expected an assignment');
  return decisionChallengeMaterial({
    id: request.id,
    revisionDigest: request.revisionDigest,
    recordVersion: request.recordVersion,
    decisionEpoch: request.decisionEpoch,
    assignment: {
      version: request.assignment.version,
      humanAuthorityEpoch: request.assignment.humanAuthorityEpoch,
    },
  } as ControlChangeRequest);
};

const decideRequest = async (
  harness: Harness,
  request: RequestView,
  outcome: 'accepted' | 'rejected',
  revisionDigest = request.revisionDigest,
  operationId = outcome === 'accepted' ? 'authority.decision.accept' : 'authority.decision.decline',
) => {
  const material = materialFor(request);
  const payload = canonicalJsonBytes({
    materialVersions: material,
    operation: CONTROL_CHANGE_DECIDE_OPERATION,
  });
  const proof = proofFor({
    privateKey: harness.privateKey,
    session: harness.session,
    payload,
    requestId: harness.nextRequestId(),
  });
  const begun = normalized(
    await invoke(harness, harness.human, 'authority.decision.begin', {
      requestId: request.id,
      sessionId: harness.session.sessionId,
      proof: { ...proof, signature: encode(proof.signature) },
    }),
  );
  expect(begun.kind).toBe('begun');
  const challenge = Buffer.from(String(begun.challenge), 'hex');
  const signature = signBytes(
    decisionChallengeSigningBytes({
      challengeId: String(begun.challengeId),
      challenge: new Uint8Array(challenge),
      operation: CONTROL_CHANGE_DECIDE_OPERATION,
      materialVersions: material,
      humanId: harness.session.humanId,
      admissionEpoch: harness.session.admissionEpoch,
      runtimeInstanceId: harness.session.runtimeInstanceId,
    }),
    harness.privateKey,
  );
  return invoke(harness, harness.human, operationId, {
    requestId: request.id,
    expectedRecordVersion: request.recordVersion,
    expectedRevisionDigest: revisionDigest,
    expectedAssignmentVersion: request.assignment?.version,
    ...(operationId === 'authority.decision.decline' ? { outcome } : {}),
    sessionId: harness.session.sessionId,
    challengeId: begun.challengeId,
    challenge: begun.challenge,
    signature: encode(signature),
  });
};

const acceptIssuance = async (harness: Harness, idempotencyKey: string) => {
  const { request } = await createdRequest(harness, idempotencyKey);
  const accepted = normalized(await decideRequest(harness, request, 'accepted'));
  expect(accepted.kind).toBe('decided');
  expect(accepted.outcome).toBe('accepted');
  const credentialId = String(accepted.credentialId);
  expect(credentialId).toMatch(/^ncr_[0-9a-f]{32}$/u);
  expect(JSON.stringify(accepted)).not.toContain('stendar_credential_');
  return credentialId;
};

const revealIssuance = (
  harness: Harness,
  principal: VerifiedPrincipalContext,
  credentialId: string,
) => invoke(harness, principal, ISSUANCE_SECRET_REVEAL_OPERATION, { credentialId });

const authenticateSecondSession = async (harness: Harness) => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const begun = await Effect.runPromise(
    harness.sessions.beginAuthentication({
      humanId: enrolledHuman,
      clientPublicKey: rawPublicKey(publicKey),
    }),
  );
  if (begun.kind !== 'challenge') throw new Error('expected a second authentication challenge');
  const authenticated = await Effect.runPromise(
    harness.sessions.completeAuthentication({
      challengeId: begun.challengeId,
      passphrase: secret,
      signature: signBytes(
        authenticationChallengeSigningBytes({
          challengeId: begun.challengeId,
          challenge: begun.challenge,
          humanId: 'human-1',
          admissionEpoch: 1,
          runtimeInstanceId: runtime,
        }),
        privateKey,
      ),
    }),
  );
  if (authenticated.kind !== 'authenticated') {
    throw new Error('expected a second live session');
  }
  const session = authenticated.session;
  return {
    principal: HumanSessionPrincipalContextSchema.parse({
      kind: 'human-session',
      humanId: 'human-1',
      authenticator: { methodClass: 'secret-knowledge', strength: 'single-factor' },
      runtimeInstanceId: runtime,
      sessionId: session.sessionId,
      authenticatedAt: session.authenticatedAt,
      authorityEpoch: session.authorityEpoch,
      workspaceId: 'default',
      scopes: [...session.scopes],
    }),
  };
};

const secretPattern = (credentialId: string) =>
  new RegExp(`^stendar_credential_${credentialId}_[A-Za-z0-9_-]{43}$`, 'u');

const cursorText = (value: unknown): string => {
  if (typeof value !== 'string') throw new TypeError('the list must return a text cursor');
  return value;
};

const signedGlobalRoute = async (harness: Harness) => {
  const mutation: RouteMutation = {
    operation: ROUTE_REPLACE_OPERATION,
    selector: { kind: 'global' },
    expectedRevision: null,
    primaryHumanId: 'human-1',
    fallback: { kind: 'none' },
  };
  const material = routeMutationMaterial(mutation);
  if (!('digest0' in material)) throw new Error('expected route material');
  const payload = canonicalJsonBytes({
    materialVersions: material,
    operation: mutation.operation,
  });
  const proof = proofFor({
    privateKey: harness.privateKey,
    session: harness.session,
    payload,
    requestId: harness.nextRequestId(),
  });
  const challenge = await Effect.runPromise(
    harness.sessions.beginChallenge({
      proof,
      payload,
      operation: mutation.operation,
      materialVersions: material,
    }),
  );
  if (challenge.kind !== 'challenge') throw new Error(JSON.stringify(challenge));
  const signature = signBytes(
    decisionChallengeSigningBytes({
      challengeId: challenge.challengeId,
      challenge: challenge.challenge,
      operation: mutation.operation,
      materialVersions: material,
      humanId: harness.session.humanId,
      admissionEpoch: harness.session.admissionEpoch,
      runtimeInstanceId: harness.session.runtimeInstanceId,
    }),
    harness.privateKey,
  );
  return {
    selector: { kind: 'global' as const },
    expectedRevision: null,
    primaryHumanId: 'human-1',
    fallback: { kind: 'none' as const },
    challengeId: challenge.challengeId,
    signature: encode(signature),
  };
};

describe('authority operations', () => {
  afterEach(() => {
    for (const directory of directories.splice(0))
      rmSync(directory, { recursive: true, force: true });
  });

  it('returns the changed version from a bounded wait after a human decides a non-human request', async () => {
    await withOperations(async (harness) => {
      const defined = harness.composition.registry.resolve(
        OperationIdSchema.parse('authority.control-change.create'),
      );
      expect(defined?.contract.execution).toEqual({
        kind: 'durable',
        idempotencyKey: 'required',
        callerRequestId: 'required',
      });
      expect(defined?.contract.stateEffect).toEqual({ kind: 'inert-create' });
      expect(defined?.contract.lifecycle.wait).toEqual({
        kind: 'bounded-record-observation',
        maximumDurationMs: 30_000,
        disconnectEffect: 'none',
      });
      const { request, record, version } = await createdRequest(harness, 'idem-wait');
      const waiting = Effect.runPromise(
        harness.composition.wait(
          agent,
          recordOf(record) as { recordType: string; recordId: string },
          RecordVersionSchema.parse(version),
          5_000,
        ),
      );
      const decided = normalized(await decideRequest(harness, request, 'rejected'));
      expect(decided.kind).toBe('decided');
      expect(decided.outcome).toBe('rejected');
      expect(JSON.stringify(decided)).not.toContain('stendar_credential_');
      const waited = await waiting;
      expect(waited.kind).toBe('record-changed');
      if (waited.kind !== 'record-changed') return;
      expect(waited.version.value).toBe(2);
      const read = normalized(
        await invoke(harness, agent, 'authority.control-change.read', { requestId: request.id }),
      );
      expect(requestView(read.request).state).toBe('rejected');
      expect(read.prompt).toBeNull();
    });
  });

  it('recovers the creator record by idempotency key and returns unknown for another principal', async () => {
    await withOperations(async (harness) => {
      const { request } = await createdRequest(harness, 'idem-recover');
      const recovered = await Effect.runPromise(harness.composition.recover(agent, 'idem-recover'));
      expect(recovered).toMatchObject({
        kind: 'recovered',
        record: {
          recordType: 'authority.control-change-request',
          recordId: request.id,
        },
        version: { value: 1 },
      });
      const hidden = await Effect.runPromise(
        harness.composition.recover(otherHuman, 'idem-recover'),
      );
      expect(hidden).toEqual({ kind: 'unknown' });
    });
  });

  it('replays the same idempotency key and rejects a different proposal without a second record', async () => {
    await withOperations(async (harness) => {
      const first = await createdRequest(harness, 'idem-replay');
      const replay = await createdRequest(harness, 'idem-replay');
      expect(replay.request.id).toBe(first.request.id);
      const mismatch = normalized(
        await invoke(
          harness,
          agent,
          'authority.control-change.create',
          createBody('idem-replay', { ...issueProposal, displayName: 'Writer' }),
        ),
      );
      expect(mismatch).toEqual({ kind: 'rejected', reason: 'idempotency-mismatch' });
      const recovered = await Effect.runPromise(harness.composition.recover(agent, 'idem-replay'));
      expect(recovered.kind).toBe('recovered');
      if (recovered.kind !== 'recovered') return;
      expect(recovered.record.recordId).toBe(first.request.id);
    });
  });

  it('rejects a duplicate scope proposal and leaves nothing to recover', async () => {
    await withOperations(async (harness) => {
      const output = normalized(
        await invoke(
          harness,
          agent,
          'authority.control-change.create',
          createBody('idem-duplicate', { ...issueProposal, scopes: ['books.read', 'books.read'] }),
        ),
      );
      expect(output).toEqual({ kind: 'rejected', reason: 'invalid-request' });
      const recovered = await Effect.runPromise(
        harness.composition.recover(agent, 'idem-duplicate'),
      );
      expect(recovered).toEqual({ kind: 'unknown' });
    });
  });

  it('rejects a whitespace display name before a request exists', async () => {
    await withOperations(async (harness) => {
      const output = normalized(
        await invoke(
          harness,
          agent,
          'authority.control-change.create',
          createBody('idem-blank', { ...issueProposal, displayName: '   ' }),
        ),
      );
      expect(output).toEqual({ kind: 'rejected', reason: 'invalid-request' });
      const recovered = await Effect.runPromise(harness.composition.recover(agent, 'idem-blank'));
      expect(recovered).toEqual({ kind: 'unknown' });
    });
  });

  it('rejects secret-shaped proposal text before a request exists and leaves the list readable', async () => {
    await withOperations(async (harness) => {
      const { request } = await createdRequest(harness, 'idem-visible');
      const secretName = normalized(
        await invoke(
          harness,
          agent,
          'authority.control-change.create',
          createBody('idem-secret-name', { ...issueProposal, displayName: '2'.repeat(20) }),
        ),
      );
      const secretScope = normalized(
        await invoke(
          harness,
          agent,
          'authority.control-change.create',
          createBody('idem-secret-scope', {
            ...issueProposal,
            scopes: ['stendar_agent_readonly'],
          }),
        ),
      );
      const recoveryCode = '0123-4567-89AB-CDEF-GHJK';
      const secretRecoveryCode = normalized(
        await invoke(
          harness,
          agent,
          'authority.control-change.create',
          createBody('idem-secret-recovery-code', {
            ...issueProposal,
            displayName: recoveryCode,
          }),
        ),
      );
      expect(secretName).toEqual(secretShapedRejection(['proposal', 'displayName']));
      expect(secretScope).toEqual(secretShapedRejection(['proposal', 'scopes', 0]));
      expect(secretRecoveryCode).toEqual(secretShapedRejection(['proposal', 'displayName']));
      expect(JSON.stringify([secretName, secretScope, secretRecoveryCode])).not.toContain(
        recoveryCode,
      );
      const recovered = await Effect.runPromise(
        harness.composition.recover(agent, 'idem-secret-name'),
      );
      expect(recovered).toEqual({ kind: 'unknown' });
      const listed = normalized(await invoke(harness, agent, 'authority.control-change.list', {}));
      expect(listed.kind).toBe('listed');
      expect(listed.requests).toEqual([matching.objectContaining({ id: request.id })]);
      expect(JSON.stringify(listed)).not.toContain(recoveryCode);
    });
  });

  it('bounds a create rejection to the first 32 flagged fields when a proposal flags more', async () => {
    await withOperations(async (harness) => {
      const rules = Array.from({ length: 40 }, (_, index) => ({
        kind: 'effect_rule',
        name: `abcdefghjkmnpqrst${String(index).padStart(3, '0')}`,
        match: {
          effectTypes: { kind: 'any' },
          accounts: { kind: 'any' },
          instruments: { kind: 'any' },
          sides: { kind: 'any' },
          executionPostures: { kind: 'any' },
        },
        result: 'deny',
      }));
      const rejected = normalized(
        await invoke(harness, harness.human, 'authority.control-change.create', {
          idempotencyKey: 'idem-many-flagged',
          callerRequestId: 'caller-idem-many-flagged',
          proposal: {
            kind: 'change_policy',
            expectedRevision: 1,
            document: { defaultDecision: 'approval_required', rules },
          },
        }),
      );
      expect(rejected).toEqual({
        kind: 'rejected',
        reason: 'invalid-request',
        fieldIssues: Array.from({ length: 32 }, (_, index) =>
          secretShapedIssue(['proposal', 'document', 'rules', index, 'name']),
        ),
      });
    });
  });

  it('rejects a create call made against contract version 3 as stale and names version 4 as current', async () => {
    await withOperations(async (harness) => {
      const result = await invoke(
        harness,
        agent,
        'authority.control-change.create',
        createBody('idem-stale-version'),
        3,
      );
      expect(result).toMatchObject({
        kind: 'invocation-rejected',
        code: 'OPERATION_VERSION_STALE',
        currentContract: { operationId: 'authority.control-change.create', contractVersion: 4 },
      });
      expect(
        await Effect.runPromise(harness.composition.recover(agent, 'idem-stale-version')),
      ).toEqual({ kind: 'unknown' });
    });
  });

  it('names the requesting agent by its registered name and ID to the requester and the assignee', async () => {
    await withOperations(async (harness) => {
      const { output, request } = await createdRequest(harness, 'idem-requester');
      const requesterRead = normalized(
        await invoke(harness, agent, 'authority.control-change.read', {
          requestId: request.id,
        }),
      );
      const assigneeRead = normalized(
        await invoke(harness, harness.human, 'authority.control-change.read', {
          requestId: request.id,
        }),
      );
      const assigneeList = normalized(
        await invoke(harness, harness.human, 'authority.control-change.list', {}),
      );
      const named = {
        revision: 'safe-principal-summary.v1',
        kind: 'safe-principal-summary',
        principalId: 'agent-1',
        principalKind: 'agent',
        displayName: 'Ledger bot',
      };
      expect({
        created: recordOf(output.request).requester,
        requesterRead: recordOf(requesterRead.request).requester,
        assigneeRead: recordOf(assigneeRead.request).requester,
        assigneeList: (assigneeList.requests as unknown[]).map(
          (listed) => recordOf(listed).requester,
        ),
      }).toStrictEqual({
        created: named,
        requesterRead: named,
        assigneeRead: named,
        assigneeList: [named],
      });
    });
  });

  it.each([
    ['an agent whose stored name is blank', 'agent-blank-name'],
    ['an agent whose stored name is longer than a summary carries', 'agent-long-name'],
    ['an agent with no registered principal', 'agent-unregistered'],
  ])('names %s by its ID alone', async (_, principalId) => {
    await withOperations(async (harness) => {
      const requester = NonHumanCredentialPrincipalContextSchema.parse({
        ...agent,
        principalId,
        credentialId: `credential-${principalId}`,
      });
      const created = normalized(
        await invoke(
          harness,
          requester,
          'authority.control-change.create',
          createBody(`idem-${principalId}`),
        ),
      );
      const read = normalized(
        await invoke(harness, harness.human, 'authority.control-change.read', {
          requestId: recordOf(created.request).id,
        }),
      );
      expect(recordOf(read.request).requester).toStrictEqual({
        revision: 'safe-principal-summary.v1',
        kind: 'safe-principal-summary',
        principalId,
        principalKind: 'agent',
      });
    });
  });

  it('names a requesting human by its registered name and ID', async () => {
    await withOperations(async (harness) => {
      const created = normalized(
        await invoke(
          harness,
          harness.human,
          'authority.control-change.create',
          createBody('idem-human-requester'),
        ),
      );
      expect(created.kind).toBe('accepted');
      expect(recordOf(created.request).requester).toStrictEqual({
        revision: 'safe-principal-summary.v1',
        kind: 'safe-principal-summary',
        principalId: 'human-1',
        principalKind: 'human',
        displayName: 'Avery',
      });
    });
  });

  it('lists the request for its requester and assignee and omits it for another human', async () => {
    await withOperations(async (harness) => {
      const { request } = await createdRequest(harness, 'idem-list');
      const requester = normalized(
        await invoke(harness, agent, 'authority.control-change.list', {}),
      );
      const assignee = normalized(
        await invoke(harness, harness.human, 'authority.control-change.list', {}),
      );
      const stranger = normalized(
        await invoke(harness, otherHuman, 'authority.control-change.list', {}),
      );
      expect(requester.requests).toEqual([matching.objectContaining({ id: request.id })]);
      expect(assignee.requests).toEqual([matching.objectContaining({ id: request.id })]);
      expect(stranger.requests).toEqual([]);
    });
  });

  it('answers the same-terms preview to any human session, naming a pending request with those terms only to a human who can open it', async () => {
    await withOperations(async (harness) => {
      const { request } = await createdRequest(harness, 'idem-preview');

      const assignee = normalized(
        await invoke(harness, harness.human, 'authority.control-change.same-terms', {
          proposal: issueProposal,
        }),
      );
      const stranger = normalized(
        await invoke(harness, otherHuman, 'authority.control-change.same-terms', {
          proposal: issueProposal,
        }),
      );

      expect({ assignee, stranger }).toStrictEqual({
        assignee: {
          kind: 'previewed',
          sameTerms: { active: [], pending: [request.id], refusesWhileActive: false },
        },
        stranger: {
          kind: 'previewed',
          sameTerms: { active: [], pending: [], refusesWhileActive: false },
        },
      });
    });
  });

  it('returns each withdrawn request across bounded pages and rejects another principal cursor', async () => {
    await withOperations(async (harness) => {
      const ids: string[] = [];
      for (let index = 0; index < 31; index += 1) {
        const { request } = await createdRequest(harness, `idem-cap-${index}`);
        ids.push(request.id);
        const withdrawn = normalized(
          await invoke(harness, agent, 'authority.control-change.withdraw', {
            requestId: request.id,
          }),
        );
        expect(requestView(recordOf(withdrawn).request).state).toBe('requester_withdrawn');
      }
      const seen: string[] = [];
      let cursor: string | undefined;
      let pages = 0;
      while (pages < 8) {
        const listed = normalized(
          await invoke(
            harness,
            agent,
            'authority.control-change.list',
            cursor === undefined ? {} : { cursor },
          ),
        );
        pages += 1;
        expect(listed.kind).toBe('listed');
        expect(Buffer.byteLength(JSON.stringify(listed))).toBeLessThanOrEqual(65_536);
        const requests = listed.requests as { id: string }[];
        expect(requests.length).toBeGreaterThan(0);
        seen.push(...requests.map((request) => request.id));
        if (pages === 1) {
          expect(requests).toEqual(
            matching.arrayContaining([matching.objectContaining({ id: ids[ids.length - 1] })]),
          );
          expect(typeof listed.nextCursor).toBe('string');
          const stolen = normalized(
            await invoke(harness, otherHuman, 'authority.control-change.list', {
              cursor: listed.nextCursor,
            }),
          );
          expect(stolen).toEqual({ kind: 'invalid-request' });
          const cursorToken = cursorText(listed.nextCursor);
          const tampered = `${cursorToken.startsWith('A') ? 'B' : 'A'}${cursorToken.slice(1)}`;
          expect(tampered).not.toBe(cursorToken);
          const forged = normalized(
            await invoke(harness, agent, 'authority.control-change.list', { cursor: tampered }),
          );
          expect(forged).toEqual({ kind: 'invalid-request' });
        }
        if (listed.nextCursor === null) break;
        cursor = cursorText(listed.nextCursor);
      }
      expect(seen).toEqual([...ids].reverse());
    });
  });

  it('keeps an older pending request on the first page after newer withdrawals fill it', async () => {
    await withOperations(async (harness) => {
      const { request: pending } = await createdRequest(harness, 'idem-old-pending', {
        ...issueProposal,
        displayName: 'Pending reader',
      });
      let lastId = '';
      for (let index = 0; index < 31; index += 1) {
        const { request } = await createdRequest(harness, `idem-after-pending-${index}`);
        expect(request.id).not.toBe(pending.id);
        lastId = request.id;
        await invoke(harness, agent, 'authority.control-change.withdraw', {
          requestId: request.id,
        });
      }
      const listed = normalized(await invoke(harness, agent, 'authority.control-change.list', {}));
      expect(listed.kind).toBe('listed');
      expect(Buffer.byteLength(JSON.stringify(listed))).toBeLessThanOrEqual(65_536);
      const requests = listed.requests as { id: string; state: string }[];
      expect(requests).toEqual(
        matching.arrayContaining([
          matching.objectContaining({ id: pending.id, state: 'pending' }),
          matching.objectContaining({ id: lastId }),
        ]),
      );
    });
  });

  it('returns a schema-max list page inside the output bound', async () => {
    await withOperations(async (harness) => {
      const proposal = {
        kind: 'issue_credential' as const,
        principalKind: 'automation' as const,
        displayName: 'b'.repeat(256),
        scopes: Array.from(
          { length: 16 },
          (_, index) => `${'a'.repeat(62)}${index.toString(16).padStart(2, '0')}`,
        ),
        expiresAt: '2027-01-01T00:00:00.000Z',
      };
      const ids: string[] = [];
      for (let index = 0; index < 31; index += 1) {
        const { request } = await createdRequest(harness, `idem-max-${index}`, proposal);
        ids.push(request.id);
        await invoke(harness, agent, 'authority.control-change.withdraw', {
          requestId: request.id,
        });
      }
      const first = normalized(await invoke(harness, agent, 'authority.control-change.list', {}));
      expect(first.kind).toBe('listed');
      expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThanOrEqual(65_536);
      expect(first.requests).toEqual(
        matching.arrayContaining([matching.objectContaining({ id: ids[ids.length - 1] })]),
      );
      const seen = [...(first.requests as { id: string }[])].map((request) => request.id);
      let cursor = first.nextCursor;
      let pages = 1;
      while (cursor !== null && pages < 8) {
        const listed = normalized(
          await invoke(harness, agent, 'authority.control-change.list', { cursor }),
        );
        pages += 1;
        expect(listed.kind).toBe('listed');
        expect(Buffer.byteLength(JSON.stringify(listed))).toBeLessThanOrEqual(65_536);
        seen.push(...(listed.requests as { id: string }[]).map((request) => request.id));
        cursor = listed.nextCursor;
      }
      expect(seen).toEqual([...ids].reverse());
    });
  });

  it('discloses every list continuation cursor, never mistaking its random seal for a recovery code', async () => {
    await withOperations(async (harness) => {
      for (let index = 0; index < 31; index += 1) {
        const { request } = await createdRequest(harness, `idem-seal-${index}`);
        await invoke(harness, agent, 'authority.control-change.withdraw', {
          requestId: request.id,
        });
      }
      const cursors = new Set<string>();
      for (let listing = 1; listing <= 6_000; listing += 1) {
        harness.clock.setWall(start + listing);
        const result = await invoke(harness, agent, 'authority.control-change.list', {});
        if (result.kind !== 'normalized-result') throw new Error(JSON.stringify(result));
        const { nextCursor } = recordOf(result.output);
        if (typeof nextCursor !== 'string') throw new Error('expected a continuation cursor');
        cursors.add(nextCursor);
      }
      expect(cursors.size).toBe(6_000);
    });
  }, 300_000);

  it('seals a list cursor inside the cursor bound for schema-maximum principal identifiers and continues with it', async () => {
    await withOperations(async (harness) => {
      const longest = NonHumanCredentialPrincipalContextSchema.parse({
        ...agent,
        principalId: `a${'p'.repeat(255)}`,
        principalKind: 'automation',
        workspaceId: `w${'s'.repeat(255)}`,
      });
      const ids: string[] = [];
      for (let index = 0; index < 31; index += 1) {
        const created = normalized(
          await invoke(
            harness,
            longest,
            'authority.control-change.create',
            createBody(`idem-longest-${index}`),
          ),
        );
        const { id } = requestView(created.request);
        ids.push(id);
        await invoke(harness, longest, 'authority.control-change.withdraw', { requestId: id });
      }
      const first = normalized(await invoke(harness, longest, 'authority.control-change.list', {}));
      expect(first.kind).toBe('listed');
      const cursor = first.nextCursor;
      if (typeof cursor !== 'string') throw new Error('expected a continuation cursor');
      expect(cursor.length).toBeLessThanOrEqual(1_024);
      const seen = (first.requests as { id: string }[]).map((request) => request.id);
      const second = normalized(
        await invoke(harness, longest, 'authority.control-change.list', { cursor }),
      );
      expect(second.kind).toBe('listed');
      seen.push(...(second.requests as { id: string }[]).map((request) => request.id));
      expect(second.nextCursor).toBeNull();
      expect(seen).toEqual([...ids].reverse());
    });
  });

  it('shows the assignee the credential scopes, expiry, and revision digest the decision must echo', async () => {
    await withOperations(async (harness) => {
      const { request } = await createdRequest(harness, 'idem-prompt');
      const read = normalized(
        await invoke(harness, harness.human, 'authority.control-change.read', {
          requestId: request.id,
        }),
      );
      const prompt = recordOf(read.prompt);
      const material = recordOf(prompt.material);
      expect(material.scopes).toEqual(['books.read']);
      expect(material.expiresAt).toBe('2027-01-01T00:00:00.000Z');
      expect(prompt.revisionDigest).toBe(request.revisionDigest);
      const decided = normalized(
        await decideRequest(harness, request, 'accepted', String(prompt.revisionDigest)),
      );
      expect(decided.kind).toBe('decided');
      expect(decided.outcome).toBe('accepted');
      expect(decided.credentialId).toMatch(/^ncr_[0-9a-f]{32}$/u);
      expect(JSON.stringify(read)).not.toContain('stendar_credential_');
    });
  });

  it('gives the assignee a decision-prompt.v2 read that carries the request expiry and no challenge expiry', async () => {
    await withOperations(async (harness) => {
      const { request } = await createdRequest(harness, 'idem-read-prompt-v2');
      const read = normalized(
        await invoke(harness, harness.human, 'authority.control-change.read', {
          requestId: request.id,
        }),
      );
      const prompt = recordOf(read.prompt);
      expect(prompt.revision).toBe('decision-prompt.v2');
      expect(prompt.expiresAt).toBe('2026-09-24T00:00:00.000Z');
      expect(prompt.challengeExpiresAt).toBeNull();
    });
  });

  it('rejects a read made against contract version 2 as stale and names version 3 as current', async () => {
    await withOperations(async (harness) => {
      const { request } = await createdRequest(harness, 'idem-read-stale-version');
      const result = await invoke(
        harness,
        harness.human,
        'authority.control-change.read',
        { requestId: request.id },
        2,
      );
      expect(result).toMatchObject({
        kind: 'invocation-rejected',
        code: 'OPERATION_VERSION_STALE',
        currentContract: { operationId: 'authority.control-change.read', contractVersion: 3 },
      });
    });
  });

  it('begins a decision with a decision-prompt.v1 that keeps the request expiry and reports the issued two-minute challenge expiry', async () => {
    await withOperations(async (harness) => {
      const { request } = await createdRequest(harness, 'idem-begin-prompt-v1');
      const proof = proofFor({
        privateKey: harness.privateKey,
        session: harness.session,
        payload: canonicalJsonBytes({
          materialVersions: materialFor(request),
          operation: CONTROL_CHANGE_DECIDE_OPERATION,
        }),
        requestId: harness.nextRequestId(),
      });
      const begun = normalized(
        await invoke(harness, harness.human, 'authority.decision.begin', {
          requestId: request.id,
          sessionId: harness.session.sessionId,
          proof: { ...proof, signature: encode(proof.signature) },
        }),
      );
      const prompt = recordOf(begun.prompt);
      expect(begun.expiresAt).toBe('2026-09-23T00:02:00.000Z');
      expect(prompt.revision).toBe('decision-prompt.v1');
      expect(prompt.expiresAt).toBe('2026-09-24T00:00:00.000Z');
      expect(prompt.challengeExpiresAt).toBe('2026-09-23T00:02:00.000Z');
    });
  });

  const beginOver = async (
    harness: Harness,
    request: RequestView,
    materialVersions: ReturnType<typeof materialFor>,
  ) => {
    const proof = proofFor({
      privateKey: harness.privateKey,
      session: harness.session,
      payload: canonicalJsonBytes({ materialVersions, operation: CONTROL_CHANGE_DECIDE_OPERATION }),
      requestId: harness.nextRequestId(),
    });
    return normalized(
      await invoke(harness, harness.human, 'authority.decision.begin', {
        requestId: request.id,
        sessionId: harness.session.sessionId,
        proof: { ...proof, signature: encode(proof.signature) },
      }),
    );
  };

  it('answers challenge_limit to a decision begin once the human holds eight open challenges', async () => {
    await withOperations(async (harness) => {
      const { request } = await createdRequest(harness, 'idem-begin-challenge-limit');
      const material = materialFor(request);
      for (let begun = 0; begun < 8; begun += 1) {
        expect((await beginOver(harness, request, material)).kind).toBe('begun');
      }
      expect(await beginOver(harness, request, material)).toEqual({ kind: 'challenge_limit' });
    });
  });

  it('answers material_changed to a decision begin whose proof signs a record version the request no longer has', async () => {
    await withOperations(async (harness) => {
      const { request } = await createdRequest(harness, 'idem-begin-material-changed');
      const stale = { ...materialFor(request), recordVersion: request.recordVersion + 1 };
      const answered = await beginOver(harness, request, stale);
      expect(answered.kind).toBe('material_changed');
      expect(recordOf(answered.request).recordVersion).toBe(request.recordVersion);
    });
  });

  it('reveals an issuance secret once to the deciding session and then reports already revealed', async () => {
    await withOperations(async (harness) => {
      const credentialId = await acceptIssuance(harness, 'idem-issuance-secret');
      const hidden = await revealIssuance(harness, agent, credentialId);
      expect(hidden).toMatchObject({ kind: 'invocation-rejected', code: 'OPERATION_UNKNOWN' });
      expect(normalized(await revealIssuance(harness, otherHuman, credentialId))).toEqual({
        kind: 'unknown',
      });
      const sameHumanOtherSession = HumanSessionPrincipalContextSchema.parse({
        ...harness.human,
        sessionId: 'session-same-human-other',
      });
      expect(
        normalized(await revealIssuance(harness, sameHumanOtherSession, credentialId)),
      ).toEqual({
        kind: 'unknown',
      });
      expect(
        normalized(await revealIssuance(harness, harness.human, `ncr_${'0'.repeat(32)}`)),
      ).toEqual({ kind: 'unknown' });
      const revealed = normalized(await revealIssuance(harness, harness.human, credentialId));
      expect(revealed).toEqual({
        kind: 'revealed',
        credentialId,
        secret: matching.stringMatching(secretPattern(credentialId)),
      });
      const secret = String(revealed.secret);
      expect(normalized(await revealIssuance(harness, harness.human, credentialId))).toEqual({
        kind: 'already_revealed',
        credentialId,
      });
      expect(harness.issuanceAudits).toEqual([
        {
          recordedAt: '2026-09-23T00:00:00.000Z',
          eventType: ISSUANCE_SECRET_REVEALED_EVENT,
          evidence: {
            credentialId,
            humanId: 'human-1',
            sessionId: harness.session.sessionId,
          },
        },
      ]);
      expect(JSON.stringify(harness.issuanceAudits)).not.toContain(secret);
      expect(readFileSync(harness.databasePath).toString('utf8')).not.toContain(secret);
    });
  });

  it('names the exact credential each accepted request issued, even when the two credentials share every listed field but their IDs', async () => {
    await withOperations(async (harness) => {
      const first = await createdRequest(harness, 'idem-receipt-first');
      const firstDecision = normalized(await decideRequest(harness, first.request, 'accepted'));
      const second = await createdRequest(harness, 'idem-receipt-second');
      const secondDecision = normalized(await decideRequest(harness, second.request, 'accepted'));
      expect(firstDecision.credentialId).not.toBe(secondDecision.credentialId);
      const listed = await harness.listCredentials();
      const withoutIds = listed.credentials.map(
        ({ id: _id, principalId: _principalId, ...listedFields }) => listedFields,
      );
      expect(withoutIds).toHaveLength(2);
      expect(withoutIds[0]).toEqual(withoutIds[1]);
      expect(
        normalized(
          await invoke(harness, harness.human, 'authority.control-change.credential-receipt', {
            requestId: first.request.id,
          }),
        ),
      ).toEqual({ kind: 'issued', credentialId: firstDecision.credentialId });
      expect(
        normalized(
          await invoke(harness, harness.human, 'authority.control-change.credential-receipt', {
            requestId: second.request.id,
          }),
        ),
      ).toEqual({ kind: 'issued', credentialId: secondDecision.credentialId });
    });
  });

  it('reports a pending credential request as pending and a rejected one as issuing nothing, and names no credential for either', async () => {
    await withOperations(async (harness) => {
      const { request } = await createdRequest(harness, 'idem-receipt-unsettled');
      expect(
        normalized(
          await invoke(harness, harness.human, 'authority.control-change.credential-receipt', {
            requestId: request.id,
          }),
        ),
      ).toEqual({ kind: 'pending' });
      expect(normalized(await decideRequest(harness, request, 'rejected')).outcome).toBe(
        'rejected',
      );
      expect(
        normalized(
          await invoke(harness, harness.human, 'authority.control-change.credential-receipt', {
            requestId: request.id,
          }),
        ),
      ).toEqual({ kind: 'not-issued', state: 'rejected' });
      expect((await harness.listCredentials()).credentials).toEqual([]);
    });
  });

  it('names no credential for an accepted request that changes the scopes of an existing credential', async () => {
    await withOperations(async (harness) => {
      const target = await acceptIssuance(harness, 'idem-receipt-target');
      const created = normalized(
        await invoke(harness, agent, 'authority.control-change.create', {
          idempotencyKey: 'idem-receipt-scope-change',
          callerRequestId: 'caller-idem-receipt-scope-change',
          proposal: {
            kind: 'change_credential_scopes',
            credentialId: target,
            scopes: ['books.read'],
            expectedCredentialVersion: 1,
          },
        }),
      );
      expect(created.kind).toBe('accepted');
      const request = requestView(created.request);
      expect(normalized(await decideRequest(harness, request, 'accepted')).outcome).toBe(
        'accepted',
      );
      expect(
        normalized(
          await invoke(harness, harness.human, 'authority.control-change.credential-receipt', {
            requestId: request.id,
          }),
        ),
      ).toEqual({ kind: 'not-issued', state: 'accepted' });
    });
  });

  it('reports a withdrawn credential request and an expired one as issuing nothing', async () => {
    await withOperations(async (harness) => {
      const withdrawn = await createdRequest(harness, 'idem-receipt-withdrawn');
      await invoke(harness, agent, 'authority.control-change.withdraw', {
        requestId: withdrawn.request.id,
      });
      const expiring = await createdRequest(harness, 'idem-receipt-expired');
      harness.clock.setWall(start + 25 * 60 * 60 * 1000);
      harness.clock.setMonotonic(start + 25 * 60 * 60 * 1000);
      expect(
        normalized(
          await invoke(harness, harness.human, 'authority.control-change.credential-receipt', {
            requestId: withdrawn.request.id,
          }),
        ),
      ).toEqual({ kind: 'not-issued', state: 'requester_withdrawn' });
      expect(
        normalized(
          await invoke(harness, harness.human, 'authority.control-change.credential-receipt', {
            requestId: expiring.request.id,
          }),
        ),
      ).toEqual({ kind: 'not-issued', state: 'approval_expired' });
    });
  });

  it('hides the credential receipt from a non-human principal', async () => {
    await withOperations(async (harness) => {
      const { request } = await createdRequest(harness, 'idem-receipt-agent');
      expect(
        await invoke(harness, agent, 'authority.control-change.credential-receipt', {
          requestId: request.id,
        }),
      ).toMatchObject({ kind: 'invocation-rejected', code: 'OPERATION_UNKNOWN' });
    });
  });

  it('answers unknown to a human who is neither the requester nor the assignee of an accepted credential request', async () => {
    await withOperations(async (harness) => {
      const { request } = await createdRequest(harness, 'idem-receipt-stranger');
      expect(normalized(await decideRequest(harness, request, 'accepted')).outcome).toBe(
        'accepted',
      );
      expect(
        normalized(
          await invoke(harness, otherHuman, 'authority.control-change.credential-receipt', {
            requestId: request.id,
          }),
        ),
      ).toEqual({ kind: 'unknown' });
    });
  });

  it('answers unknown for a request ID that names no request', async () => {
    await withOperations(async (harness) => {
      expect(
        normalized(
          await invoke(harness, harness.human, 'authority.control-change.credential-receipt', {
            requestId: `ccr_${'0'.repeat(32)}`,
          }),
        ),
      ).toEqual({ kind: 'unknown' });
    });
  });

  it('discards the issuance secret when the transport session is not the signed session', async () => {
    await withOperations(async (harness) => {
      const second = await authenticateSecondSession(harness);
      const { request } = await createdRequest(harness, 'idem-session-binding');
      const material = materialFor(request);
      const payload = canonicalJsonBytes({
        materialVersions: material,
        operation: CONTROL_CHANGE_DECIDE_OPERATION,
      });
      const proof = proofFor({
        privateKey: harness.privateKey,
        session: harness.session,
        payload,
        requestId: harness.nextRequestId(),
      });
      const begun = normalized(
        await invoke(harness, harness.human, 'authority.decision.begin', {
          requestId: request.id,
          sessionId: harness.session.sessionId,
          proof: { ...proof, signature: encode(proof.signature) },
        }),
      );
      expect(begun.kind).toBe('begun');
      const signature = signBytes(
        decisionChallengeSigningBytes({
          challengeId: String(begun.challengeId),
          challenge: new Uint8Array(Buffer.from(String(begun.challenge), 'hex')),
          operation: CONTROL_CHANGE_DECIDE_OPERATION,
          materialVersions: material,
          humanId: harness.session.humanId,
          admissionEpoch: harness.session.admissionEpoch,
          runtimeInstanceId: harness.session.runtimeInstanceId,
        }),
        harness.privateKey,
      );
      const decided = normalized(
        await invoke(harness, second.principal, 'authority.decision.accept', {
          requestId: request.id,
          expectedRecordVersion: request.recordVersion,
          expectedRevisionDigest: request.revisionDigest,
          expectedAssignmentVersion: request.assignment?.version,
          sessionId: harness.session.sessionId,
          challengeId: begun.challengeId,
          challenge: begun.challenge,
          signature: encode(signature),
        }),
      );
      expect(decided.kind).toBe('decided');
      expect(decided.outcome).toBe('accepted');
      expect(JSON.stringify(decided)).not.toContain('stendar_credential_');
      const credentialId = String(decided.credentialId);
      expect(normalized(await revealIssuance(harness, harness.human, credentialId))).toEqual({
        kind: 'unknown',
      });
      expect(normalized(await revealIssuance(harness, second.principal, credentialId))).toEqual({
        kind: 'unknown',
      });
    });
  });

  it('reveals inside the window and returns expired at the window boundary without the secret', async () => {
    await withOperations(async (harness) => {
      const inside = 10_000;
      harness.clock.setMonotonic(inside);
      const first = await acceptIssuance(harness, 'idem-window-inside');
      harness.clock.setMonotonic(inside + ISSUANCE_SECRET_REVEAL_WINDOW_MILLISECONDS - 1);
      const revealed = normalized(await revealIssuance(harness, harness.human, first));
      expect(revealed.kind).toBe('revealed');
      expect(String(revealed.secret)).toMatch(secretPattern(first));
      const boundary = 80_000;
      harness.clock.setMonotonic(boundary);
      const second = await acceptIssuance(harness, 'idem-window-boundary');
      harness.clock.setMonotonic(boundary + ISSUANCE_SECRET_REVEAL_WINDOW_MILLISECONDS);
      const expired = normalized(await revealIssuance(harness, harness.human, second));
      expect(expired).toEqual({ kind: 'expired', credentialId: second });
      expect(JSON.stringify(expired)).not.toContain('stendar_credential_');
    });
  });

  it('returns unknown after the deciding session ends and keeps the secret out of the response', async () => {
    await withOperations(async (harness) => {
      const credentialId = await acceptIssuance(harness, 'idem-session-end');
      const ended = await Effect.runPromise(
        harness.sessions.endSession({
          proof: proofFor({
            privateKey: harness.privateKey,
            session: harness.session,
            payload: new Uint8Array(),
            requestId: harness.nextRequestId(),
            methodId: SESSION_END_METHOD,
          }),
          payload: new Uint8Array(),
        }),
      );
      expect(ended).toEqual({ kind: 'ended', sessionId: harness.session.sessionId });
      const revealed = normalized(await revealIssuance(harness, harness.human, credentialId));
      expect(revealed).toEqual({ kind: 'unknown' });
      expect(JSON.stringify(revealed)).not.toContain('stendar_credential_');
      expect(readFileSync(harness.databasePath).toString('utf8')).not.toContain(
        'stendar_credential_',
      );
    });
  });

  it('discards the issuance secret when authenticator invalidation drops the deciding session', async () => {
    await withOperations(async (harness) => {
      const credentialId = await acceptIssuance(harness, 'idem-authenticator-invalidation');
      await Effect.runPromise(
        harness.sessions.invalidateAuthenticator({
          humanId: enrolledHuman,
          revocationVersion: harness.session.revocationVersion + 1,
        }),
      );
      const revealed = normalized(await revealIssuance(harness, harness.human, credentialId));
      expect(revealed).toEqual({ kind: 'unknown' });
      expect(JSON.stringify(revealed)).not.toContain('stendar_credential_');
      expect(harness.issuanceAudits).toEqual([]);
      expect(readFileSync(harness.databasePath).toString('utf8')).not.toContain(
        'stendar_credential_',
      );
    });
  });

  it('discards the issuance secret when the decide clock fails after acceptance', async () => {
    await withOperations(async (harness) => {
      const { request } = await createdRequest(harness, 'idem-clock-fail');
      harness.failMonotonicNow.current = true;
      const decided = normalized(await decideRequest(harness, request, 'accepted'));
      expect(decided.kind).toBe('decided');
      expect(decided.outcome).toBe('accepted');
      const credentialId = String(decided.credentialId);
      expect(credentialId).toMatch(/^ncr_[0-9a-f]{32}$/u);
      expect(JSON.stringify(decided)).not.toContain('stendar_credential_');
      expect(normalized(await revealIssuance(harness, harness.human, credentialId))).toEqual({
        kind: 'unknown',
      });
      expect(readFileSync(harness.databasePath).toString('utf8')).not.toContain(
        'stendar_credential_',
      );
    });
  });

  it('discards the issuance secret when the deciding session ends before park finishes', async () => {
    await withOperations(async (harness) => {
      const { request } = await createdRequest(harness, 'idem-park-race');
      let ended: unknown;
      harness.duringMonotonicNow.current = async () => {
        ended = await Effect.runPromise(
          harness.sessions.endSession({
            proof: proofFor({
              privateKey: harness.privateKey,
              session: harness.session,
              payload: new Uint8Array(),
              requestId: harness.nextRequestId(),
              methodId: SESSION_END_METHOD,
            }),
            payload: new Uint8Array(),
          }),
        );
      };
      const decided = normalized(await decideRequest(harness, request, 'accepted'));
      expect(ended).toEqual({ kind: 'ended', sessionId: harness.session.sessionId });
      expect(decided.kind).toBe('decided');
      expect(decided.outcome).toBe('accepted');
      const credentialId = String(decided.credentialId);
      expect(normalized(await revealIssuance(harness, harness.human, credentialId))).toEqual({
        kind: 'unknown',
      });
      expect(JSON.stringify(decided)).not.toContain('stendar_credential_');
    });
  });

  it('returns the issuance secret after the reveal audit even if the deciding session ends during that write', async () => {
    await withOperations(async (harness) => {
      const credentialId = await acceptIssuance(harness, 'idem-audit-then-end');
      let ended: unknown;
      harness.afterIssuanceAudit.current = async () => {
        ended = await Effect.runPromise(
          harness.sessions.endSession({
            proof: proofFor({
              privateKey: harness.privateKey,
              session: harness.session,
              payload: new Uint8Array(),
              requestId: harness.nextRequestId(),
              methodId: SESSION_END_METHOD,
            }),
            payload: new Uint8Array(),
          }),
        );
      };
      const revealed = normalized(await revealIssuance(harness, harness.human, credentialId));
      expect(ended).toEqual({ kind: 'ended', sessionId: harness.session.sessionId });
      expect(revealed).toEqual({
        kind: 'revealed',
        credentialId,
        secret: matching.stringMatching(secretPattern(credentialId)),
      });
      expect(harness.issuanceAudits).toEqual([
        {
          recordedAt: '2026-09-23T00:00:00.000Z',
          eventType: ISSUANCE_SECRET_REVEALED_EVENT,
          evidence: {
            credentialId,
            humanId: 'human-1',
            sessionId: harness.session.sessionId,
          },
        },
      ]);
      expect(JSON.stringify(harness.issuanceAudits)).not.toContain(String(revealed.secret));
    });
  });

  it('returns unknown for a parked secret after the composition process is replaced', async () => {
    let credentialId = '';
    let databasePath = '';
    await withOperations(async (harness) => {
      credentialId = await acceptIssuance(harness, 'idem-abrupt-composition');
      databasePath = harness.databasePath;
      expect(readFileSync(databasePath).toString('utf8')).not.toContain('stendar_credential_');
    });
    await withOperations(async (harness) => {
      const revealed = normalized(await revealIssuance(harness, harness.human, credentialId));
      expect(revealed).toEqual({ kind: 'unknown' });
      expect(readFileSync(harness.databasePath).toString('utf8')).not.toContain(
        'stendar_credential_',
      );
    }, databasePath);
  });

  it('keeps the parked secret when the reveal audit fails and reveals it on retry', async () => {
    await withOperations(async (harness) => {
      const credentialId = await acceptIssuance(harness, 'idem-audit-fail');
      harness.failIssuanceAudit.current = true;
      const failed = await revealIssuance(harness, harness.human, credentialId);
      expect(failed).toMatchObject({ kind: 'disclosure-failure', code: 'DISCLOSURE_FAILED' });
      expect(JSON.stringify(failed)).not.toContain('stendar_credential_');
      harness.failIssuanceAudit.current = false;
      const revealed = normalized(await revealIssuance(harness, harness.human, credentialId));
      expect(revealed.kind).toBe('revealed');
      expect(String(revealed.secret)).toMatch(secretPattern(credentialId));
    });
  });

  it('reveals the exact issued secret on retry after the reveal audit fails', async () => {
    await withOperations(async (harness) => {
      const issued = (credentialId: string) =>
        `stendar_credential_${credentialId}_${Buffer.alloc(32, 7).toString('base64url')}`;
      harness.issuedSecret.current = (credentialId) => ({
        kind: 'single-reveal',
        reveal: () => issued(credentialId),
      });
      const credentialId = await acceptIssuance(harness, 'idem-audit-fail-exact');
      harness.failIssuanceAudit.current = true;
      const failed = await revealIssuance(harness, harness.human, credentialId);
      expect(failed).toMatchObject({ kind: 'disclosure-failure', code: 'DISCLOSURE_FAILED' });
      expect(harness.issuanceAudits).toEqual([]);
      harness.failIssuanceAudit.current = false;
      expect(normalized(await revealIssuance(harness, harness.human, credentialId))).toEqual({
        kind: 'revealed',
        credentialId,
        secret: issued(credentialId),
      });
      expect(harness.issuanceAudits).toHaveLength(1);
    });
  });

  it('records no reveal when the disclosure scan rejects the issued secret and a retry returns unknown', async () => {
    await withOperations(async (harness) => {
      harness.issuedSecret.current = (credentialId) => ({
        kind: 'single-reveal',
        reveal: () =>
          `stendar_credential_${credentialId}_-0123-4567-89AB-CDEF-GHJK-${'A'.repeat(17)}`,
      });
      const credentialId = await acceptIssuance(harness, 'idem-scan-rejects');
      const rejected = await revealIssuance(harness, harness.human, credentialId);
      expect(rejected).toMatchObject({ kind: 'disclosure-failure', code: 'DISCLOSURE_FAILED' });
      expect(JSON.stringify(rejected)).not.toContain('stendar_credential_');
      expect(harness.issuanceAudits).toEqual([]);
      expect(normalized(await revealIssuance(harness, harness.human, credentialId))).toEqual({
        kind: 'unknown',
      });
      expect(harness.issuanceAudits).toEqual([]);
    });
  });

  it('records no reveal when the parked secret cannot be revealed and a retry returns unknown', async () => {
    await withOperations(async (harness) => {
      harness.issuedSecret.current = () => ({
        kind: 'single-reveal',
        reveal: () => {
          throw new TypeError('credential secret was already revealed');
        },
      });
      const credentialId = await acceptIssuance(harness, 'idem-reveal-throws');
      expect(normalized(await revealIssuance(harness, harness.human, credentialId))).toEqual({
        kind: 'unknown',
      });
      expect(harness.issuanceAudits).toEqual([]);
      expect(normalized(await revealIssuance(harness, harness.human, credentialId))).toEqual({
        kind: 'unknown',
      });
      expect(harness.issuanceAudits).toEqual([]);
    });
  });

  it('lets one of two concurrent reveals return the secret and the other already revealed', async () => {
    await withOperations(async (harness) => {
      const credentialId = await acceptIssuance(harness, 'idem-contention');
      const [first, second] = await Promise.all([
        revealIssuance(harness, harness.human, credentialId),
        revealIssuance(harness, harness.human, credentialId),
      ]);
      const outputs = [normalized(first), normalized(second)];
      const revealed = outputs.filter((output) => output.kind === 'revealed');
      const repeated = outputs.filter((output) => output.kind === 'already_revealed');
      expect(revealed).toHaveLength(1);
      expect(repeated).toEqual([{ kind: 'already_revealed', credentialId }]);
      expect(String(revealed[0]?.secret)).toMatch(secretPattern(credentialId));
    });
  });

  it('refuses an accepted outcome on the decline operation as invalid input and leaves the request pending, so only the accept operation grants', async () => {
    await withOperations(async (harness) => {
      const { request } = await createdRequest(harness, 'idem-decline-accept');
      const refused = await decideRequest(
        harness,
        request,
        'accepted',
        request.revisionDigest,
        'authority.decision.decline',
      );
      expect(refused).toMatchObject({ kind: 'invocation-rejected', code: 'INPUT_INVALID' });
      const stillPending = normalized(
        await invoke(harness, agent, 'authority.control-change.read', { requestId: request.id }),
      );
      expect(requestView(stillPending.request).state).toBe('pending');
    });
  });

  it('hides accept from a non-human, so an agent cannot grant itself the request, and leaves it pending', async () => {
    await withOperations(async (harness) => {
      const { request } = await createdRequest(harness, 'idem-agent-accept');
      const hidden = await invoke(harness, agent, 'authority.decision.accept', {
        requestId: request.id,
        expectedRecordVersion: 1,
        expectedRevisionDigest: request.revisionDigest,
        expectedAssignmentVersion: 1,
        sessionId: 'session-agent',
        challengeId: 'hch_0123456789abcdef0123456789abcdef',
        challenge: Buffer.alloc(32).toString('hex'),
        signature: encode(Buffer.alloc(64)),
      });
      expect(hidden).toMatchObject({ kind: 'invocation-rejected', code: 'OPERATION_UNKNOWN' });
      const stillPending = normalized(
        await invoke(harness, agent, 'authority.control-change.read', { requestId: request.id }),
      );
      expect(requestView(stillPending.request).state).toBe('pending');
    });
  });

  it('hides decline from a non-human and forbids a human who is not the assignee', async () => {
    await withOperations(async (harness) => {
      const { request } = await createdRequest(harness, 'idem-forbid');
      const hidden = await invoke(harness, agent, 'authority.decision.decline', {
        requestId: request.id,
        expectedRecordVersion: 1,
        expectedRevisionDigest: request.revisionDigest,
        expectedAssignmentVersion: 1,
        outcome: 'rejected',
        sessionId: 'session-agent',
        challengeId: 'hch_0123456789abcdef0123456789abcdef',
        challenge: Buffer.alloc(32).toString('hex'),
        signature: encode(Buffer.alloc(64)),
      });
      expect(hidden).toMatchObject({ kind: 'invocation-rejected', code: 'OPERATION_UNKNOWN' });
      const forbidden = normalized(
        await invoke(harness, otherHuman, 'authority.decision.decline', {
          requestId: request.id,
          expectedRecordVersion: 1,
          expectedRevisionDigest: request.revisionDigest,
          expectedAssignmentVersion: 1,
          outcome: 'rejected',
          sessionId: 'session-other',
          challengeId: 'hch_0123456789abcdef0123456789abcdef',
          challenge: Buffer.alloc(32).toString('hex'),
          signature: encode(Buffer.alloc(64)),
        }),
      );
      expect(forbidden).toEqual({ kind: 'forbidden' });
      const stillPending = normalized(
        await invoke(harness, agent, 'authority.control-change.read', { requestId: request.id }),
      );
      expect(requestView(stillPending.request).state).toBe('pending');
    });
  });

  it('refuses a signed route change while the clock is uncertain and stores no route', async () => {
    await withOperations(async (harness) => {
      const signed = await signedGlobalRoute(harness);
      harness.clock.setStatus('clock_uncertain');
      expect(
        normalized(await invoke(harness, harness.human, 'authority.routes.replace', signed)),
      ).toEqual({ kind: 'clock_uncertain' });
      harness.clock.setStatus('trusted');
      const history = normalized(
        await invoke(harness, harness.human, 'authority.routes.history', {
          selector: { kind: 'global' },
        }),
      );
      expect(history.revisions).toEqual([]);
    });
  });

  it('requires the routing grant and a fresh challenge before replacing a route', async () => {
    await withOperations(async (harness) => {
      const input = {
        selector: { kind: 'global' as const },
        expectedRevision: null,
        primaryHumanId: 'human-1',
        fallback: { kind: 'none' as const },
        challengeId: 'hch_0123456789abcdef0123456789abcdef',
        signature: encode(Buffer.alloc(64)),
      };
      const forbidden = normalized(
        await invoke(harness, otherHuman, 'authority.routes.replace', input),
      );
      expect(forbidden).toEqual({ kind: 'forbidden' });
      const unauthenticated = normalized(
        await invoke(harness, harness.human, 'authority.routes.replace', input),
      );
      expect(unauthenticated).toEqual({ kind: 'authentication_required' });
      const replaced = normalized(
        await invoke(
          harness,
          harness.human,
          'authority.routes.replace',
          await signedGlobalRoute(harness),
        ),
      );
      expect(replaced).toEqual({
        kind: 'replaced',
        selectorKey: matching.any(String),
        revision: 1,
      });
      const listed = normalized(await invoke(harness, harness.human, 'authority.routes.list', {}));
      expect(listed.routes).toEqual(
        matching.arrayContaining([
          matching.objectContaining({
            selector: { kind: 'global' },
            revision: 1,
            primaryHumanId: 'human-1',
          }),
        ]),
      );
      const history = normalized(
        await invoke(harness, harness.human, 'authority.routes.history', {
          selector: { kind: 'global' },
        }),
      );
      expect(history.revisions).toEqual([
        matching.objectContaining({ revision: 1, mutation: 'replace', primaryHumanId: 'human-1' }),
      ]);
      const grants = normalized(await invoke(harness, harness.human, 'authority.grants.read', {}));
      expect(grants.grants).toEqual([
        matching.objectContaining({
          permission: 'approval_routing:manage',
          humanId: 'human-1',
          revokedAt: null,
        }),
      ]);
      for (let revision = 2; revision <= 65; revision += 1) {
        const nextMutation: RouteMutation = {
          operation: ROUTE_REPLACE_OPERATION,
          selector: { kind: 'global' },
          expectedRevision: revision - 1,
          primaryHumanId: 'human-1',
          fallback: { kind: 'none' },
        };
        const nextMaterial = routeMutationMaterial(nextMutation);
        if (!('digest0' in nextMaterial)) throw new Error('expected route material');
        const nextPayload = canonicalJsonBytes({
          materialVersions: nextMaterial,
          operation: nextMutation.operation,
        });
        const nextProof = proofFor({
          privateKey: harness.privateKey,
          session: harness.session,
          payload: nextPayload,
          requestId: harness.nextRequestId(),
        });
        const nextChallenge = await Effect.runPromise(
          harness.sessions.beginChallenge({
            proof: nextProof,
            payload: nextPayload,
            operation: nextMutation.operation,
            materialVersions: nextMaterial,
          }),
        );
        if (nextChallenge.kind !== 'challenge') throw new Error(JSON.stringify(nextChallenge));
        const nextSignature = signBytes(
          decisionChallengeSigningBytes({
            challengeId: nextChallenge.challengeId,
            challenge: nextChallenge.challenge,
            operation: nextMutation.operation,
            materialVersions: nextMaterial,
            humanId: harness.session.humanId,
            admissionEpoch: harness.session.admissionEpoch,
            runtimeInstanceId: harness.session.runtimeInstanceId,
          }),
          harness.privateKey,
        );
        const nextReplaced = normalized(
          await invoke(harness, harness.human, 'authority.routes.replace', {
            selector: { kind: 'global' },
            expectedRevision: revision - 1,
            primaryHumanId: 'human-1',
            fallback: { kind: 'none' },
            challengeId: nextChallenge.challengeId,
            signature: encode(nextSignature),
          }),
        );
        expect(nextReplaced).toMatchObject({ kind: 'replaced', revision });
      }
      const cappedHistory = normalized(
        await invoke(harness, harness.human, 'authority.routes.history', {
          selector: { kind: 'global' },
        }),
      );
      expect(cappedHistory.kind).toBe('history');
      expect(cappedHistory.revisions).toHaveLength(64);
      expect(cappedHistory.revisions).toEqual(
        matching.arrayContaining([matching.objectContaining({ revision: 65 })]),
      );
    });
  });

  it('leaves no recoverable request when create audit fails', async () => {
    await withOperations(async (harness) => {
      harness.failAudit.current = true;
      const failed = await invoke(
        harness,
        agent,
        'authority.control-change.create',
        createBody('idem-audit'),
      );
      expect(failed.kind).toBe('disclosure-failure');
      harness.failAudit.current = false;
      const recovered = await Effect.runPromise(harness.composition.recover(agent, 'idem-audit'));
      expect(recovered).toEqual({ kind: 'unknown' });
      const { request } = await createdRequest(harness, 'idem-audit');
      expect(request.state).toBe('pending');
    });
  });

  it('recovers a committed request after the database scope is released and opened again', async () => {
    const saved = await withOperations(async (harness) => {
      const { request } = await createdRequest(harness, 'idem-reopen');
      return { databasePath: harness.databasePath, recordId: request.id };
    });
    await withOperations(async (harness) => {
      const recovered = await Effect.runPromise(harness.composition.recover(agent, 'idem-reopen'));
      expect(recovered).toMatchObject({
        kind: 'recovered',
        record: { recordId: saved.recordId },
        version: { value: 1 },
      });
      const read = normalized(
        await invoke(harness, agent, 'authority.control-change.read', {
          requestId: saved.recordId,
        }),
      );
      expect(requestView(read.request).state).toBe('pending');
    }, saved.databasePath);
  });

  it('leaves the request pending when a wait ends without a decision', async () => {
    await withOperations(async (harness) => {
      const { request, record, version } = await createdRequest(harness, 'idem-observe');
      const waited = await Effect.runPromise(
        harness.composition.wait(
          agent,
          { recordType: String(record.recordType), recordId: String(record.recordId) },
          RecordVersionSchema.parse(version),
          40,
        ),
      );
      expect(waited.kind).toBe('record-unchanged');
      if (waited.kind !== 'record-unchanged') return;
      expect(waited.version.value).toBe(1);
      expect(waited.continuationAfterMs).toBe(40);
      const hidden = await Effect.runPromise(
        harness.composition.wait(
          otherHuman,
          { recordType: String(record.recordType), recordId: String(record.recordId) },
          { value: 1 },
          40,
        ),
      );
      expect(hidden).toEqual({ kind: 'unknown' });
      const read = normalized(
        await invoke(harness, agent, 'authority.control-change.read', { requestId: request.id }),
      );
      expect(requestView(read.request).state).toBe('pending');
    });
  });

  it('withdraws a request for its requester and forbids another principal', async () => {
    await withOperations(async (harness) => {
      const { request } = await createdRequest(harness, 'idem-withdraw');
      const forbidden = normalized(
        await invoke(harness, otherHuman, 'authority.control-change.withdraw', {
          requestId: request.id,
        }),
      );
      expect(forbidden).toEqual({ kind: 'forbidden' });
      const withdrawn = normalized(
        await invoke(harness, agent, 'authority.control-change.withdraw', {
          requestId: request.id,
        }),
      );
      expect(requestView(recordOf(withdrawn).request).state).toBe('requester_withdrawn');
      const read = normalized(
        await invoke(harness, agent, 'authority.control-change.read', { requestId: request.id }),
      );
      expect(requestView(read.request).state).toBe('requester_withdrawn');
    });
  });

  it('reports an existing assignment from routing retry for a session without scope claims', async () => {
    await withOperations(async (harness) => {
      const { request } = await createdRequest(harness, 'idem-retry');
      const retried = normalized(
        await invoke(harness, harness.human, 'authority.routing.retry', {
          requestId: request.id,
          expectedRecordVersion: request.recordVersion,
          expectedRevisionDigest: request.revisionDigest,
        }),
      );
      expect(retried.kind).toBe('assignment-exists');
      const hidden = await invoke(harness, agent, 'authority.routing.retry', {
        requestId: request.id,
        expectedRecordVersion: request.recordVersion,
        expectedRevisionDigest: request.revisionDigest,
      });
      expect(hidden).toMatchObject({ kind: 'invocation-rejected', code: 'OPERATION_UNKNOWN' });
    });
  });

  it('stores creation time plus 90 days when a credential request omits its expiry, shows that date to the assignee, and issues the credential with exactly that date', async () => {
    await withOperations(async (harness) => {
      const { output, request } = await createdRequest(
        harness,
        'idem-default-lifetime',
        defaultLifetimeProposal,
      );
      expect(recordOf(recordOf(output.request).proposal).expiresAt).toBe(
        '2026-12-22T00:00:00.000Z',
      );
      const read = normalized(
        await invoke(harness, harness.human, 'authority.control-change.read', {
          requestId: request.id,
        }),
      );
      const prompt = recordOf(read.prompt);
      expect(recordOf(prompt.material).expiresAt).toBe('2026-12-22T00:00:00.000Z');
      expect(prompt.revisionDigest).toBe(request.revisionDigest);
      harness.clock.setWall(start + 300_000);
      harness.clock.setMonotonic(start + 300_000);
      const decided = normalized(await decideRequest(harness, request, 'accepted'));
      expect(decided.outcome).toBe('accepted');
      const listed = await harness.listCredentials();
      expect(listed.credentials).toEqual([
        matching.objectContaining({
          id: decided.credentialId,
          issuedAt: '2026-09-23T00:05:00.000Z',
          expiresAt: '2026-12-22T00:00:00.000Z',
        }),
      ]);
    });
  });

  it('replays a later retry of a credential request without an expiry as the original request and its original expiry', async () => {
    await withOperations(async (harness) => {
      const first = await createdRequest(harness, 'idem-default-replay', defaultLifetimeProposal);
      harness.clock.setWall(start + 60_000);
      harness.clock.setMonotonic(start + 60_000);
      const replay = await createdRequest(harness, 'idem-default-replay', defaultLifetimeProposal);
      expect(replay.request.id).toBe(first.request.id);
      expect(recordOf(recordOf(replay.output.request).proposal).expiresAt).toBe(
        '2026-12-22T00:00:00.000Z',
      );
      const mismatch = normalized(
        await invoke(
          harness,
          agent,
          'authority.control-change.create',
          createBody('idem-default-replay', issueProposal),
        ),
      );
      expect(mismatch).toEqual({ kind: 'rejected', reason: 'idempotency-mismatch' });
    });
  });

  it('coalesces a later duplicate agent credential request without an expiry into the pending request and its original expiry', async () => {
    await withOperations(async (harness) => {
      const first = await createdRequest(harness, 'idem-default-first', defaultLifetimeProposal);
      harness.clock.setWall(start + 60_000);
      harness.clock.setMonotonic(start + 60_000);
      const duplicate = await createdRequest(
        harness,
        'idem-default-duplicate',
        defaultLifetimeProposal,
      );
      expect(duplicate.request.id).toBe(first.request.id);
      expect(recordOf(recordOf(duplicate.output.request).proposal).expiresAt).toBe(
        '2026-12-22T00:00:00.000Z',
      );
    });
  });

  it('rejects a credential request whose expiry is null or not a timestamp and leaves nothing to recover', async () => {
    await withOperations(async (harness) => {
      for (const [index, expiresAt] of [null, '90d'].entries()) {
        const key = `idem-hostile-expiry-${index}`;
        const result = await invoke(harness, agent, 'authority.control-change.create', {
          idempotencyKey: key,
          callerRequestId: `caller-${key}`,
          proposal: { ...defaultLifetimeProposal, expiresAt },
        });
        expect(result).toMatchObject({ kind: 'invocation-rejected', code: 'INPUT_INVALID' });
        expect(await Effect.runPromise(harness.composition.recover(agent, key))).toEqual({
          kind: 'unknown',
        });
      }
    });
  });

  it('rejects a credential request without an expiry when the clock is uncertain and fixes no expiry to recover', async () => {
    await withOperations(async (harness) => {
      harness.clock.setStatus('clock_uncertain');
      const output = normalized(
        await invoke(
          harness,
          agent,
          'authority.control-change.create',
          createBody('idem-default-clock', defaultLifetimeProposal),
        ),
      );
      expect(output).toEqual({ kind: 'rejected', reason: 'clock-uncertain' });
      expect(
        await Effect.runPromise(harness.composition.recover(agent, 'idem-default-clock')),
      ).toEqual({ kind: 'unknown' });
    });
  });

  it('fixes the default expiry from the retry that commits after a failed create audit left no request', async () => {
    await withOperations(async (harness) => {
      harness.failAudit.current = true;
      const failed = await invoke(
        harness,
        agent,
        'authority.control-change.create',
        createBody('idem-default-audit', defaultLifetimeProposal),
      );
      expect(failed.kind).toBe('disclosure-failure');
      harness.failAudit.current = false;
      expect(
        await Effect.runPromise(harness.composition.recover(agent, 'idem-default-audit')),
      ).toEqual({ kind: 'unknown' });
      harness.clock.setWall(start + 60_000);
      harness.clock.setMonotonic(start + 60_000);
      const { output } = await createdRequest(
        harness,
        'idem-default-audit',
        defaultLifetimeProposal,
      );
      expect(recordOf(recordOf(output.request).proposal).expiresAt).toBe(
        '2026-12-22T00:01:00.000Z',
      );
    });
  });

  it('rejects create when the clock is uncertain', async () => {
    await withOperations(async (harness) => {
      harness.clock.setStatus('clock_uncertain');
      const output = normalized(
        await invoke(harness, agent, 'authority.control-change.create', createBody('idem-clock')),
      );
      expect(output).toEqual({ kind: 'rejected', reason: 'clock-uncertain' });
    });
  });
});
