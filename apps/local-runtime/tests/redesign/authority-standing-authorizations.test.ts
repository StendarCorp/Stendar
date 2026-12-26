import {
  ownerGrant,
  recordFixtureOwnerOn,
} from '../../../../control/tests/support/owner-decision.js';
import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AUDIT_PERSISTENCE_DEFINITIONS,
  appendAuditRecord,
  makeAuditPersistence,
} from '@stendar/control/audit/assembly';
import { grantId } from '@stendar/control/authority';
import {
  AUTHORITY_PERSISTENCE_DEFINITIONS,
  commitEnrollmentGlobalRoute,
  commitInitialRoutingGrant,
  type AuthorityPersistenceAccess,
} from '@stendar/control/authority/assembly';
import {
  CONTROL_CHANGE_TERMS_DIGEST_PERSISTENCE_DEFINITIONS,
  CONTROL_CHANGE_V2_PERSISTENCE_DEFINITIONS,
  CONTROL_CHANGE_V2_TABLES,
  createControlChangeOwner,
} from '@stendar/control/authority/control-changes/assembly';
import {
  CONTROL_CHANGE_SAME_TERMS_LIMIT,
  ControlChangeSameTermsWireSchema,
  controlChangeGrantTermsDigest,
  controlChangeRequestId,
  type ControlChangeProposalV2,
  type ControlChangeRequest,
  type ControlChangeRequestV2,
} from '@stendar/control/authority/control-changes';
import {
  CONTROL_CHANGE_DECIDE_OPERATION,
  decisionChallengeMaterial,
} from '@stendar/control/authority/decisions';
import { ControlChangeAcceptanceRejected } from '@stendar/control/authority/decisions/assembly';
import { createDecisionOwner } from '@stendar/control/authority/decisions/assembly';
import {
  RESERVATION_PERSISTENCE_DEFINITIONS,
  commitActualUsage,
  reserveCapacity,
} from '@stendar/control/authority/reservations/assembly';
import {
  StandingAuthorizationDocumentSchema,
  standingAuthorizationId,
  type StandingAuthorizationDocument,
  type StandingAuthorizationId,
  type StandingAuthorizationSubject,
} from '@stendar/control/authority/standing-authorizations';
import {
  STANDING_AUTHORIZATION_PERSISTENCE_DEFINITIONS,
  applyAcceptedStandingAuthorization,
  checkStandingAuthorizationForCommitment,
  grantCapacityRequest,
  listStandingAuthorizationsForPrincipal,
  readMaximumStandingAuthorizationSequence,
  revokeStandingAuthorization,
  selectStandingAuthorization,
  type StandingAuthorizationPersistenceAccess,
} from '@stendar/control/authority/standing-authorizations/assembly';
import {
  EffectFactsSchema,
  canonicalJsonBytes,
  canonicalJsonSha256,
  canonicalJsonStringify,
  parseDecimal,
  type EffectFacts,
} from '@stendar/control/contracts';
import {
  HumanSessionPrincipalContextSchema,
  NonHumanCredentialPrincipalContextSchema,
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
} from '@stendar/control/identity/credentials/assembly';
import {
  AUTHENTICATION_SETTINGS_PERSISTENCE_DEFINITION,
  CHALLENGE_BEGIN_METHOD,
  acquireHumanSessions,
  authenticationChallengeSigningBytes,
  decisionChallengeSigningBytes,
  sessionProofSigningBytes,
  type HumanSession,
  type HumanSessionService,
} from '@stendar/control/identity/sessions/assembly';
import { acquireAuthenticationAdmissionController } from '@stendar/control/identity/throttle/assembly';
import {
  monotonicEpoch,
  type PassphraseDerivationResource,
  type TransactionContext,
  type TrustedClockResource,
} from '@stendar/control/resources';
import {
  initializeFreshSqliteProductDatabase,
  openSqliteProductDatabase,
  type SqliteProductDatabaseResource,
} from '../../src/adapters/sqlite-product-database.js';
import {
  controlChangeActiveGrantReaders,
  m3AcceptanceAppliers,
} from '../../src/exchange-lifecycle/assembly.js';
import { commitEnrolledPassphrase } from '../../../../control/tests/support/enrolled-passphrase.js';
import { matching } from '../../../../tests/matchers.js';
import { noActiveGrants } from '../../../../control/tests/support/control-change-no-active-grants.js';
import { whileOpen } from '../../../../control/tests/support/open-limits.js';
import { columnsOf } from '../../../../control/tests/support/stored-columns.js';

const directories: string[] = [];
const secret = 'abcdefghijklmno';
const start = Date.UTC(2026, 9, 8);
const runtime = 'runtime-standing-authorizations';
const enrolledHuman = humanId('human-1');
const day = 86_400_000;
const iso = (milliseconds: number): string => new Date(milliseconds).toISOString();
const actionA = `act_${'a'.repeat(32)}`;
const actionB = `act_${'b'.repeat(32)}`;
const unknownGrant = standingAuthorizationId(`sta_${'9'.repeat(32)}`);

const agentOne: StandingAuthorizationSubject = { principalKind: 'agent', principalId: 'agent-1' };
const agentTwo: StandingAuthorizationSubject = { principalKind: 'agent', principalId: 'agent-2' };

const agentPrincipal = (principalId: string, workspaceId = 'default') =>
  NonHumanCredentialPrincipalContextSchema.parse({
    kind: 'non-human-credential',
    principalId,
    principalKind: 'agent',
    credentialId: `credential-${principalId}`,
    expiresAt: '2027-01-01T00:00:00.000Z',
    revocationVersion: 1,
    workspaceId,
    scopes: ['standing-authorizations:read'],
  });

const document = (
  overrides: Partial<Record<keyof StandingAuthorizationDocument, unknown>> = {},
): StandingAuthorizationDocument =>
  StandingAuthorizationDocumentSchema.parse({
    subject: agentOne,
    workspaceId: 'default',
    effectType: 'exchange_order',
    accounts: { kind: 'list', values: ['venue-account-1'] },
    instruments: { kind: 'list', values: ['BTC-USD'] },
    sides: { kind: 'any' },
    executionPostures: { kind: 'list', values: ['verification_fixture'] },
    executionBindings: { kind: 'any' },
    perActionNotional: { kind: 'bounded', amount: '100' },
    rollingNotional: { kind: 'bounded', amount: '10', windowMilliseconds: day },
    rollingCount: { kind: 'bounded', count: 5, windowMilliseconds: day },
    expiry: { kind: 'no_expiry' },
    composition: { kind: 'standalone_only' },
    uncertainty: { kind: 'none' },
    ...overrides,
  });

const facts = (overrides: Partial<Record<keyof EffectFacts, unknown>> = {}): EffectFacts =>
  EffectFactsSchema.parse({
    effectType: 'exchange_order',
    workspaceId: 'default',
    accountId: 'venue-account-1',
    instrumentIds: ['BTC-USD'],
    side: 'buy',
    executionPosture: 'verification_fixture',
    bindingId: 'verification-venue',
    bindingRevision: 1,
    capabilityDigest: 'cd'.repeat(32),
    recoveryStrength: 'conclusive_lookup',
    worstCaseNotional: '5',
    count: 1,
    ...overrides,
  });

const rawPublicKey = (publicKey: KeyObject): Uint8Array => {
  const der = publicKey.export({ format: 'der', type: 'spki' });
  return new Uint8Array(der.subarray(der.length - 32));
};

const signBytes = (message: Uint8Array, privateKey: KeyObject): Uint8Array =>
  new Uint8Array(sign(null, Buffer.from(message), privateKey));

interface Harness {
  readonly resource: SqliteProductDatabaseResource;
  readonly access: AuthorityPersistenceAccess & StandingAuthorizationPersistenceAccess;
  readonly sessions: HumanSessionService;
  readonly session: HumanSession;
  readonly privateKey: KeyObject;
  readonly principal: ReturnType<typeof HumanSessionPrincipalContextSchema.parse>;
  readonly append: (
    context: TransactionContext,
    record: Parameters<typeof appendAuditRecord>[1]['record'],
  ) => void;
}

const withDatabase = async <A>(run: (harness: Harness) => Promise<A>): Promise<A> => {
  const directory = mkdtempSync(join(tmpdir(), 'stendar-standing-authorizations-'));
  directories.push(directory);
  const databasePath = join(directory, 'product.sqlite');
  const clock: TrustedClockResource = {
    monotonicEpoch: () => Effect.succeed(monotonicEpoch('standing-authorizations-epoch')),
    monotonicNow: () => Effect.succeed(start),
    wallClockNow: () => Effect.succeed(start),
    withCheckpoint(observe) {
      return observe(() => this.readCheckpoint());
    },
    readCheckpoint: () =>
      Effect.succeed({
        wallClockMilliseconds: start,
        monotonicMilliseconds: start,
        monotonicEpoch: monotonicEpoch('standing-authorizations-epoch'),
        status: 'trusted',
        lastTrustedWallClockMilliseconds: start,
      }),
  };
  const derivation: PassphraseDerivationResource = {
    derive: ({ normalizedSecret, salt }) =>
      Effect.succeed({
        kind: 'derived',
        verifier: new Uint8Array(
          createHash('sha256').update(normalizedSecret).update(salt).digest(),
        ),
      }),
  };
  await Effect.runPromise(
    initializeFreshSqliteProductDatabase({ databasePath, busyTimeoutMs: 2_000 }),
  );
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const resource = yield* openSqliteProductDatabase({ databasePath, busyTimeoutMs: 2_000 });
        if (resource.kind !== 'healthy') throw new Error('expected a healthy database');
        const access: Harness['access'] = {
          queryRows: (context, sql, parameters) =>
            resource.readTransaction(context).queryRows(sql, parameters),
          execute: (context, sql, parameters) =>
            resource.writeTransaction(context).execute(sql, parameters),
        };
        const admission = yield* acquireAuthenticationAdmissionController();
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
              ...RESERVATION_PERSISTENCE_DEFINITIONS,
              ...STANDING_AUTHORIZATION_PERSISTENCE_DEFINITIONS,
            ]) {
              access.execute(context, definition.createStatement);
            }
            access.execute(
              context,
              "INSERT INTO stendar_identity_humans (id, display_name, authority_state, authority_epoch, created_at) VALUES ('human-1', 'Avery', 'active', 1, '2026-10-08T00:00:00.000Z')",
            );
            recordFixtureOwnerOn(resource, context, 'human-1');
            access.execute(
              context,
              "INSERT INTO stendar_identity_workspaces (id, state) VALUES ('default', 'open')",
            );
            access.execute(
              context,
              "INSERT INTO stendar_identity_memberships (workspace_id, human_id) VALUES ('default', 'human-1')",
            );
          }),
        );
        const identity = createIdentityOwner({ resource, access, derivation, clock, admission });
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
            commitEnrollmentGlobalRoute(context, {
              access,
              choice: 'global',
              humanId: enrolledHuman,
              attemptId: 'standing-authorizations-route',
            });
          }),
        );
        const sessions = yield* acquireHumanSessions({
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
        const { privateKey, publicKey } = generateKeyPairSync('ed25519');
        const begun = yield* sessions.beginAuthentication({
          humanId: enrolledHuman,
          clientPublicKey: rawPublicKey(publicKey),
        });
        if (begun.kind !== 'challenge') throw new Error('expected an authentication challenge');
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
        if (authenticated.kind !== 'authenticated') throw new Error('expected a human session');
        const persistence = makeAuditPersistence({ resource, access });
        return yield* Effect.promise(() =>
          run({
            resource,
            access,
            sessions,
            session: authenticated.session,
            privateKey,
            principal: HumanSessionPrincipalContextSchema.parse({
              kind: 'human-session',
              humanId: 'human-1',
              authenticator: { methodClass: 'secret-knowledge', strength: 'single-factor' },
              runtimeInstanceId: runtime,
              sessionId: authenticated.session.sessionId,
              authenticatedAt: authenticated.session.authenticatedAt,
              authorityEpoch: authenticated.session.authorityEpoch,
              workspaceId: 'default',
              scopes: ['approval_routing:manage'],
            }),
            append: (context, record) => {
              appendAuditRecord(context, { persistence, record });
            },
          }),
        );
      }),
    ),
  );
};

const write = <A>(harness: Harness, operation: (context: TransactionContext) => A) =>
  Effect.runPromise(
    harness.resource.write((context) =>
      Effect.try({ try: () => operation(context), catch: (cause) => cause }),
    ),
  );

const attemptWrite = <A>(harness: Harness, operation: (context: TransactionContext) => A) =>
  Effect.runPromise(
    Effect.result(
      harness.resource.write((context) =>
        Effect.try({ try: () => operation(context), catch: (cause) => cause }),
      ),
    ),
  );

const read = <A>(harness: Harness, operation: (context: TransactionContext) => A) =>
  Effect.runPromise(harness.resource.read((context) => Effect.sync(() => operation(context))));

const query = (harness: Harness, sql: string, parameters?: readonly unknown[]) =>
  read(harness, (context) => columnsOf(harness.access.queryRows(context, sql, parameters)));

const injectFault = (harness: Harness, sql: string) =>
  write(harness, (context) => harness.resource.writeTransaction(context).execute(sql));

const grantRows = (harness: Harness) =>
  query(
    harness,
    'SELECT id, sequence, version, subject_kind, subject_id, workspace_id, status, accepted_request_id, created_by_human_id, created_at, revoked_at, revoked_by_human_id FROM stendar_authority_standing_authorizations ORDER BY sequence',
  );

const auditRows = (harness: Harness) =>
  query(
    harness,
    'SELECT scope, event_type, evidence_json, actor_id FROM stendar_audit_records ORDER BY ordinal',
  );

let requestCounter = 0;

const acceptedRequest = (
  standing: StandingAuthorizationDocument,
): ControlChangeRequest<
  Extract<ControlChangeProposalV2, { readonly kind: 'create_standing_authorization' }>
> => {
  requestCounter += 1;
  return {
    id: controlChangeRequestId(`ccr_${requestCounter.toString(16).padStart(32, '0')}`),
    requester: { kind: 'agent', id: standing.subject.principalId },
    requesterDisplayName: null,
    workspaceId: standing.workspaceId,
    category: 'financial_authority',
    proposal: { kind: 'create_standing_authorization', document: standing },
    revisionDigest: 'ab'.repeat(32),
    disclosureDigest: 'cd'.repeat(32),
    expiresAt: iso(start + day),
    state: 'accepted',
    pendingReason: null,
    decisionEpoch: 1,
    recordVersion: 2,
    callerRequestId: `caller-${String(requestCounter)}`,
    assignment: null,
  };
};

const createGrant = async (
  harness: Harness,
  standing: StandingAuthorizationDocument,
): Promise<StandingAuthorizationId> => {
  const request = acceptedRequest(standing);
  await write(harness, (context) =>
    applyAcceptedStandingAuthorization(context, {
      appendAudit: () => undefined,
      access: harness.access,
      request,
      humanId: enrolledHuman,
      recordedAt: iso(start),
    }),
  );
  const rows = await query(
    harness,
    'SELECT id FROM stendar_authority_standing_authorizations WHERE accepted_request_id = ?',
    [request.id],
  );
  return standingAuthorizationId(String(rows[0]?.id));
};

const maximumSequence = (harness: Harness) =>
  read(harness, (context) =>
    readMaximumStandingAuthorizationSequence(context, { access: harness.access }),
  );

const select = (
  harness: Harness,
  input: {
    readonly facts?: EffectFacts;
    readonly proposer?: StandingAuthorizationSubject;
    readonly coverageCutoff: number;
    readonly now?: number;
    readonly excludeIds?: readonly StandingAuthorizationId[];
    readonly excludeActionId?: string;
  },
) =>
  read(harness, (context) =>
    whileOpen(
      selectStandingAuthorization(context, {
        access: harness.access,
        facts: input.facts ?? facts(),
        proposer: input.proposer ?? agentOne,
        coverageCutoff: input.coverageCutoff,
        now: input.now ?? start,
        excludeIds: input.excludeIds ?? [],
        ...(input.excludeActionId === undefined ? {} : { excludeActionId: input.excludeActionId }),
      }),
    ),
  );

const commitmentCheck = (
  harness: Harness,
  id: StandingAuthorizationId,
  input: { readonly version?: number; readonly facts?: EffectFacts; readonly now?: number } = {},
) =>
  read(harness, (context) =>
    checkStandingAuthorizationForCommitment(context, {
      access: harness.access,
      id,
      version: input.version ?? 1,
      facts: input.facts ?? facts(),
      proposer: agentOne,
      now: input.now ?? start,
    }),
  );

const revoke = (harness: Harness, id: StandingAuthorizationId, expectedVersion: number) =>
  write(harness, (context) =>
    revokeStandingAuthorization(context, {
      access: harness.access,
      id,
      expectedVersion,
      humanId: enrolledHuman,
      recordedAt: iso(start + 1_000),
      appendAudit: harness.append,
    }),
  );

const reserveForGrant = (
  harness: Harness,
  actionId: string,
  id: StandingAuthorizationId,
  standing: StandingAuthorizationDocument,
  worstCaseNotional: string,
) =>
  write(harness, (context) =>
    reserveCapacity(context, {
      access: harness.access,
      actionId,
      requests: [
        grantCapacityRequest({
          grant: { id, document: standing },
          facts: facts({ worstCaseNotional }),
        }),
      ],
      now: start,
      recordedAt: iso(start),
    }),
  );

const decideRequest = async (
  harness: Harness,
  request: ControlChangeRequestV2,
  outcome: 'accepted' | 'rejected',
) => {
  const decisions = createDecisionOwner({
    activeGrants: controlChangeActiveGrantReaders,
    resource: harness.resource,
    sessions: harness.sessions,
    access: harness.access,
    credentials: createCredentialOwner({ access: harness.access, scopes: ['books.read'] }),
    clock: {
      wallClockNow: () => Effect.succeed(start),
      readCheckpoint: () => Effect.succeed({ status: 'trusted' as const }),
    },
    runtimeInstanceId: runtime,
    appendAudit: harness.append,
    acceptanceAppliers: m3AcceptanceAppliers(harness.append),
  });
  const material = decisionChallengeMaterial(request);
  const payload = canonicalJsonBytes({
    materialVersions: material,
    operation: CONTROL_CHANGE_DECIDE_OPERATION,
  });
  const fields = {
    runtimeInstanceId: harness.session.runtimeInstanceId,
    sessionId: harness.session.sessionId,
    use: { kind: 'method' as const, methodId: CHALLENGE_BEGIN_METHOD },
    payloadDigest: createHash('sha256').update(payload).digest('hex'),
    requestId: `decision-${request.id}-${outcome}`,
    clientTimestamp: '2026-10-08T00:00:00.000Z',
  };
  const begun = await Effect.runPromise(
    decisions.beginDecision({
      principal: harness.principal,
      requestId: request.id,
      sessionId: harness.session.sessionId,
      proof: {
        ...fields,
        signature: signBytes(sessionProofSigningBytes(fields), harness.privateKey),
      },
    }),
  );
  if (begun.kind !== 'begun') throw new Error(`expected a decision challenge: ${begun.kind}`);
  return Effect.runPromise(
    decisions.decide({
      grant: ownerGrant('human-1', 'fixture.grant'),
      principal: harness.principal,
      requestId: request.id,
      sessionId: harness.session.sessionId,
      expectedRecordVersion: request.recordVersion,
      expectedRevisionDigest: request.revisionDigest,
      expectedAssignmentVersion: request.assignment?.version ?? 0,
      outcome,
      challengeId: begun.challengeId,
      challenge: begun.challenge,
      signature: signBytes(
        decisionChallengeSigningBytes({
          challengeId: begun.challengeId,
          challenge: begun.challenge,
          operation: CONTROL_CHANGE_DECIDE_OPERATION,
          materialVersions: material,
          humanId: harness.session.humanId,
          admissionEpoch: harness.session.admissionEpoch,
          runtimeInstanceId: harness.session.runtimeInstanceId,
        }),
        harness.privateKey,
      ),
    }),
  );
};

const createStandingRequest = (
  harness: Harness,
  standing: StandingAuthorizationDocument,
  idempotencyKey = 'idem-standing',
) =>
  createAgentRequest(harness, {
    workspaceId: standing.workspaceId,
    idempotencyKey,
    proposal: { kind: 'create_standing_authorization', document: standing },
  });

const createAgentRequest = async (
  harness: Harness,
  input: {
    readonly workspaceId: string;
    readonly idempotencyKey: string;
    readonly proposal: unknown;
  },
) => {
  const { workspaceId, idempotencyKey, proposal } = input;
  const owner = createControlChangeOwner({
    activeGrants: noActiveGrants,
    proposalCompleters: {},
    resource: harness.resource,
    access: harness.access,
    clock: {
      wallClockNow: () => Effect.succeed(start),
      readCheckpoint: () => Effect.succeed({ status: 'trusted' as const }),
    },
    runtimeInstanceId: runtime,
    appendAudit: harness.append,
  });
  const created = await Effect.runPromise(
    owner.create({
      principal: agentPrincipal('agent-1', workspaceId),
      body: {
        idempotencyKey,
        callerRequestId: `caller-${idempotencyKey}`,
        operationId: 'authority.control-change.create',
        operationContractDigest: 'ab'.repeat(32),
        proposal,
      },
    }),
  );
  if (created.kind !== 'accepted') throw new Error(`expected a pending request: ${created.kind}`);
  return created.request;
};

const requestIds = (harness: Harness) =>
  query(harness, `SELECT id FROM ${CONTROL_CHANGE_V2_TABLES.requests} ORDER BY rowid`).then(
    (rows) => rows.map((row) => String(row.id)),
  );

let pendingRowCounter = 0;

const insertPendingRequestRow = (
  harness: Harness,
  input: {
    readonly kind: string;
    readonly proposalJson: string;
    readonly termsDigest: string | null;
    readonly assignedHumanId: string | null;
  },
) => {
  pendingRowCounter += 1;
  const id = `ccr_${(pendingRowCounter + 0xf000).toString(16).padStart(32, '0')}`;
  return write(harness, (context) => {
    harness.access.execute(
      context,
      `INSERT INTO ${CONTROL_CHANGE_V2_TABLES.requests} (id, requester_kind, requester_id, requester_credential_id, workspace_id, kind, category, proposed_revision_json, revision_digest, disclosure_json, disclosure_digest, terms_digest, target_credential_id, expires_at, state, pending_reason, decision_epoch, record_version, caller_request_id, runtime_instance_id, created_at) VALUES (?, 'agent', 'agent-1', 'credential-agent-1', 'default', ?, 'financial_authority', ?, ?, '{}', ?, ?, NULL, ?, 'pending', NULL, 1, 1, ?, ?, ?)`,
      [
        id,
        input.kind,
        input.proposalJson,
        'ab'.repeat(32),
        'cd'.repeat(32),
        input.termsDigest,
        iso(start + day),
        `caller-${id}`,
        runtime,
        iso(start),
      ],
    );
    if (input.assignedHumanId !== null) {
      harness.access.execute(
        context,
        `INSERT INTO ${CONTROL_CHANGE_V2_TABLES.assignments} (request_id, assignment_version, request_version, revision_digest, decision_epoch, selector_key, route_revision, assigned_human_id, human_authority_epoch, fallback_human_id, fallback_delay_ms, runtime_instance_id, cause, assigned_at, status) VALUES (?, 1, 1, ?, 1, 'global', 1, ?, 1, NULL, NULL, ?, 'initial_resolution', ?, 'active')`,
        [id, 'ab'.repeat(32), input.assignedHumanId, runtime, iso(start)],
      );
    }
    return id;
  });
};

const previewSameTermsAs = (
  harness: Harness,
  principal: unknown,
  standing: StandingAuthorizationDocument,
) =>
  Effect.runPromise(
    createControlChangeOwner({
      activeGrants: controlChangeActiveGrantReaders,
      proposalCompleters: {},
      resource: harness.resource,
      access: harness.access,
      clock: {
        wallClockNow: () => Effect.succeed(start),
        readCheckpoint: () => Effect.succeed({ status: 'trusted' as const }),
      },
      runtimeInstanceId: runtime,
      appendAudit: harness.append,
    }).sameTermsForProposal(principal, {
      kind: 'create_standing_authorization',
      document: standing,
    }),
  );

const previewSameTerms = (harness: Harness, standing: StandingAuthorizationDocument) =>
  previewSameTermsAs(harness, harness.principal, standing);

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('standing authorization creation through control-change acceptance', () => {
  it('creates a grant with sequence 1 and version 1 in the decision transaction that accepts the request', async () => {
    await withDatabase(async (harness) => {
      const standing = document();
      const request = await createStandingRequest(harness, standing);
      expect(await maximumSequence(harness)).toBe(0);

      const decided = await decideRequest(harness, request, 'accepted');

      expect(decided.kind === 'decided' ? decided.request.state : decided.kind).toBe('accepted');
      const rows = await grantRows(harness);
      expect(rows).toEqual([
        {
          id: matching.stringMatching(/^sta_[0-9a-f]{32}$/u),
          sequence: 1,
          version: 1,
          subject_kind: 'agent',
          subject_id: 'agent-1',
          workspace_id: 'default',
          status: 'active',
          accepted_request_id: request.id,
          created_by_human_id: 'human-1',
          created_at: iso(start),
          revoked_at: null,
          revoked_by_human_id: null,
        },
      ]);
      expect(await maximumSequence(harness)).toBe(1);
      expect(await select(harness, { coverageCutoff: 1 })).toEqual({
        id: rows[0]?.id,
        version: 1,
        document: standing,
      });
    });
  });

  it('audits the created grant in the workspace of its document in the decision transaction that accepts the request', async () => {
    await withDatabase(async (harness) => {
      const standing = document({ workspaceId: 'workspace-beta' });
      const request = await createStandingRequest(harness, standing);

      await decideRequest(harness, request, 'accepted');

      const [grant] = await query(
        harness,
        'SELECT id, document_digest FROM stendar_authority_standing_authorizations',
      );
      expect(
        (await auditRows(harness))
          .filter((row) => row.event_type === 'authority.standing-authorization.create')
          .map(
            (row): Record<string, unknown> => ({
              ...row,
              evidence_json: JSON.parse(String(row.evidence_json)),
            }),
          ),
      ).toEqual([
        {
          scope: 'workspace-beta',
          event_type: 'authority.standing-authorization.create',
          actor_id: 'human-1',
          evidence_json: {
            requestId: request.id,
            standingAuthorizationId: grant?.id,
            version: 1,
            documentDigest: grant?.document_digest,
            stendarAttribution: { actorId: 'human-1', subjectCredentialIds: [] },
          },
        },
      ]);
    });
  });

  it('refuses a stored grant whose document text was re-spelled without changing its value', async () => {
    await withDatabase(async (harness) => {
      const request = await createStandingRequest(harness, document());
      await decideRequest(harness, request, 'accepted');
      await injectFault(
        harness,
        "UPDATE stendar_authority_standing_authorizations SET document_json = ' ' || document_json",
      );

      await expect(select(harness, { coverageCutoff: 1 })).rejects.toMatchObject({
        _tag: 'StandingAuthorizationStoredFactError',
      });
    });
  });

  it('records neither the acceptance, the grant, nor any audit record when the grant audit append fails', async () => {
    await withDatabase(async (harness) => {
      const request = await createStandingRequest(harness, document());
      const auditedBefore = await auditRows(harness);
      await injectFault(
        harness,
        "CREATE TRIGGER fail_standing_create_audit BEFORE INSERT ON stendar_audit_records WHEN NEW.event_type = 'authority.standing-authorization.create' BEGIN SELECT RAISE(ABORT, 'injected audit fault'); END",
      );

      const failed = await Effect.runPromise(
        Effect.result(Effect.tryPromise(() => decideRequest(harness, request, 'accepted'))),
      );

      expect(failed._tag).toBe('Failure');
      expect(await grantRows(harness)).toEqual([]);
      expect(
        await query(harness, `SELECT state FROM ${CONTROL_CHANGE_V2_TABLES.requests}`),
      ).toEqual([{ state: 'pending' }]);
      expect(await query(harness, `SELECT * FROM ${CONTROL_CHANGE_V2_TABLES.decisions}`)).toEqual(
        [],
      );
      expect(await auditRows(harness)).toEqual(auditedBefore);
    });
  });

  it('refuses to accept a second request for a standing authorization identical to an active one, leaving one grant and the second request pending', async () => {
    await withDatabase(async (harness) => {
      const standing = document();
      const first = await createStandingRequest(harness, standing, 'idem-standing-1');
      await decideRequest(harness, first, 'accepted');
      const second = await createStandingRequest(harness, standing, 'idem-standing-2');
      expect(second.id).not.toBe(first.id);

      const decided = await decideRequest(harness, second, 'accepted');

      expect(decided).toEqual({
        kind: 'action_stale',
        request: matching.objectContaining({ id: second.id, state: 'pending' }),
      });
      expect((await grantRows(harness)).map((row) => row.accepted_request_id)).toEqual([first.id]);
    });
  });

  it.each(['2026-10-20T00:00:00Z', '2026-10-20T01:00:00+01:00', '2026-10-20T00:00:00.000000Z'])(
    'refuses to accept a request for a standing authorization identical to an active one but for its expiry spelled %s, leaving one grant',
    async (spelling) => {
      await withDatabase(async (harness) => {
        const expiring = document({
          expiry: { kind: 'at', expiresAt: '2026-10-20T00:00:00.000Z' },
        });
        const first = await createStandingRequest(harness, expiring, 'idem-standing-1');
        await decideRequest(harness, first, 'accepted');
        const second = await createStandingRequest(
          harness,
          { ...expiring, expiry: { kind: 'at', expiresAt: spelling } },
          'idem-standing-2',
        );

        const decided = await decideRequest(harness, second, 'accepted');

        expect(decided).toEqual({
          kind: 'action_stale',
          request: matching.objectContaining({ id: second.id, state: 'pending' }),
        });
        expect((await grantRows(harness)).map((row) => row.accepted_request_id)).toEqual([
          first.id,
        ]);
      });
    },
  );

  it('names the active standing authorization that already has the proposed document in a same-terms preview and creates no request', async () => {
    await withDatabase(async (harness) => {
      const standing = document();
      const active = await createGrant(harness, standing);

      const preview = await previewSameTerms(harness, standing);

      expect(preview).toEqual({
        kind: 'previewed',
        sameTerms: { active: [active], pending: [], refusesWhileActive: true },
      });
      expect(await requestIds(harness)).toEqual([]);
    });
  });

  it('names a pending request that already has the proposed document in a same-terms preview and creates no request', async () => {
    await withDatabase(async (harness) => {
      const standing = document();
      const pending = await createStandingRequest(harness, standing, 'idem-standing-1');

      const preview = await previewSameTerms(harness, standing);

      expect(preview).toEqual({
        kind: 'previewed',
        sameTerms: { active: [], pending: [pending.id], refusesWhileActive: true },
      });
      expect(await requestIds(harness)).toEqual([pending.id]);
    });
  });

  it('names in a same-terms preview only the pending requests with the proposed document that the asking human can open', async () => {
    await withDatabase(async (harness) => {
      const standing = document();
      const termsDigest = controlChangeGrantTermsDigest({
        requester: { kind: 'agent', id: standing.subject.principalId },
        proposal: { kind: 'create_standing_authorization', document: standing },
      });
      if (termsDigest === null) throw new Error('a standing document has grant terms');
      const proposalJson = canonicalJsonStringify({
        kind: 'create_standing_authorization',
        document: standing,
      });
      const assigned = await insertPendingRequestRow(harness, {
        kind: 'create_standing_authorization',
        proposalJson,
        termsDigest,
        assignedHumanId: enrolledHuman,
      });
      await insertPendingRequestRow(harness, {
        kind: 'create_standing_authorization',
        proposalJson,
        termsDigest,
        assignedHumanId: 'human-2',
      });
      await insertPendingRequestRow(harness, {
        kind: 'create_standing_authorization',
        proposalJson,
        termsDigest,
        assignedHumanId: null,
      });

      expect(await previewSameTerms(harness, standing)).toEqual({
        kind: 'previewed',
        sameTerms: { active: [], pending: [assigned], refusesWhileActive: true },
      });
    });
  });

  it('holds the same-terms preview to the published bound when more active grants and pending requests than the bound have the proposed document', async () => {
    await withDatabase(async (harness) => {
      const standing = document();
      const termsDigest = controlChangeGrantTermsDigest({
        requester: { kind: 'agent', id: standing.subject.principalId },
        proposal: { kind: 'create_standing_authorization', document: standing },
      });
      if (termsDigest === null) throw new Error('a standing document has grant terms');
      for (let index = 0; index <= CONTROL_CHANGE_SAME_TERMS_LIMIT; index += 1) {
        await createGrant(harness, standing);
        await insertPendingRequestRow(harness, {
          kind: 'create_standing_authorization',
          proposalJson: canonicalJsonStringify({
            kind: 'create_standing_authorization',
            document: standing,
          }),
          termsDigest,
          assignedHumanId: enrolledHuman,
        });
      }

      const preview = await previewSameTerms(harness, standing);

      expect(
        preview.kind === 'previewed' && preview.sameTerms !== null
          ? {
              active: preview.sameTerms.active.length,
              pending: preview.sameTerms.pending.length,
              published: ControlChangeSameTermsWireSchema.safeParse(preview.sameTerms).success,
            }
          : preview,
      ).toStrictEqual({
        active: CONTROL_CHANGE_SAME_TERMS_LIMIT,
        pending: CONTROL_CHANGE_SAME_TERMS_LIMIT,
        published: true,
      });
    });
  });

  it('answers the same-terms preview of a proposed document while another pending request of the same kind holds a proposal that no longer parses', async () => {
    await withDatabase(async (harness) => {
      const standing = document();
      const pending = await createStandingRequest(harness, standing, 'idem-standing-1');
      const unreadable = await insertPendingRequestRow(harness, {
        kind: 'create_standing_authorization',
        proposalJson: '{"kind":"create_standing_authorization"}',
        termsDigest: 'ef'.repeat(32),
        assignedHumanId: enrolledHuman,
      });

      const preview = await previewSameTerms(harness, standing);

      expect(preview).toEqual({
        kind: 'previewed',
        sameTerms: { active: [], pending: [pending.id], refusesWhileActive: true },
      });
      expect(await requestIds(harness)).toEqual([pending.id, unreadable]);
    });
  });

  it('names no grant in a same-terms preview asked for by the agent the document names, even while an active grant has that document', async () => {
    await withDatabase(async (harness) => {
      const standing = document();
      await createGrant(harness, standing);

      const preview = await previewSameTermsAs(
        harness,
        agentPrincipal('agent-1', standing.workspaceId),
        standing,
      );

      expect(preview).toEqual({ kind: 'previewed', sameTerms: null });
    });
  });

  it('reports no same terms in a preview of a document that no active grant and no pending request has', async () => {
    await withDatabase(async (harness) => {
      await createGrant(
        harness,
        document({ perActionNotional: { kind: 'bounded', amount: '50' } }),
      );

      const preview = await previewSameTerms(harness, document());

      expect(preview).toEqual({
        kind: 'previewed',
        sameTerms: { active: [], pending: [], refusesWhileActive: true },
      });
    });
  });

  it('accepts a request whose document matches only a revoked or an expired standing authorization', async () => {
    await withDatabase(async (harness) => {
      const standing = document();
      const expiring = document({ expiry: { kind: 'at', expiresAt: iso(start) } });
      const revoked = await createGrant(harness, standing);
      await revoke(harness, revoked, 1);
      const expired = await createGrant(harness, expiring);

      const renewed = await createGrant(harness, standing);
      const repeated = await createGrant(harness, expiring);

      expect((await grantRows(harness)).map((row) => ({ id: row.id, status: row.status }))).toEqual(
        [
          { id: revoked, status: 'revoked' },
          { id: expired, status: 'active' },
          { id: renewed, status: 'active' },
          { id: repeated, status: 'active' },
        ],
      );
    });
  });

  it('creates no grant when the request is rejected', async () => {
    await withDatabase(async (harness) => {
      const request = await createStandingRequest(harness, document());

      const decided = await decideRequest(harness, request, 'rejected');

      expect(decided.kind === 'decided' ? decided.request.state : decided.kind).toBe('rejected');
      expect(await grantRows(harness)).toEqual([]);
      expect(await maximumSequence(harness)).toBe(0);
    });
  });

  it('does not store a standing grant when the accepted request workspace differs from the document workspace', async () => {
    await withDatabase(async (harness) => {
      const standing = document({ workspaceId: 'other' });
      const request = { ...acceptedRequest(standing), workspaceId: 'default' };

      const result = await attemptWrite(harness, (context) =>
        applyAcceptedStandingAuthorization(context, {
          appendAudit: () => undefined,
          access: harness.access,
          request,
          humanId: enrolledHuman,
          recordedAt: iso(start),
        }),
      );

      expect(result._tag).toBe('Failure');
      if (result._tag === 'Failure') {
        expect(result.failure).toBeInstanceOf(ControlChangeAcceptanceRejected);
      }
      expect(await grantRows(harness)).toEqual([]);
      expect(await maximumSequence(harness)).toBe(0);
    });
  });

  it('records neither the acceptance nor a grant when storage fails at the grant insert', async () => {
    await withDatabase(async (harness) => {
      const request = await createStandingRequest(harness, document());
      await injectFault(
        harness,
        "CREATE TRIGGER fail_standing_insert BEFORE INSERT ON stendar_authority_standing_authorizations BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END",
      );

      const failed = await Effect.runPromise(
        Effect.result(Effect.tryPromise(() => decideRequest(harness, request, 'accepted'))),
      );

      expect(failed._tag).toBe('Failure');
      expect(await grantRows(harness)).toEqual([]);
      expect(
        await query(harness, `SELECT state FROM ${CONTROL_CHANGE_V2_TABLES.requests}`),
      ).toEqual([{ state: 'pending' }]);
      expect(await query(harness, `SELECT * FROM ${CONTROL_CHANGE_V2_TABLES.decisions}`)).toEqual(
        [],
      );
    });
  });
});

const releasedExpiry = '2026-11-07T09:00:00+02:00';
const releasedExpiryInstant = '2026-11-07T07:00:00.000Z';

const respellStoredExpiry = (json: string): { readonly json: string; readonly digest: string } => {
  const value: unknown = JSON.parse(
    json.replace(`"${releasedExpiryInstant}"`, `"${releasedExpiry}"`),
  );
  return { json: canonicalJsonStringify(value), digest: canonicalJsonSha256(value) };
};

const respellStoredRequest = async (
  harness: Harness,
  requestId: string,
  respell: (json: string) => { readonly json: string; readonly digest: string },
) => {
  const stored = await query(
    harness,
    `SELECT proposed_revision_json, disclosure_json FROM ${CONTROL_CHANGE_V2_TABLES.requests} WHERE id = ?`,
    [requestId],
  );
  const proposal = respell(String(stored[0]?.proposed_revision_json));
  const disclosure = respell(String(stored[0]?.disclosure_json));
  await write(harness, (context) =>
    harness.access.execute(
      context,
      `UPDATE ${CONTROL_CHANGE_V2_TABLES.requests} SET proposed_revision_json = ?, revision_digest = ?, disclosure_json = ?, disclosure_digest = ?, terms_digest = NULL WHERE id = ?`,
      [proposal.json, proposal.digest, disclosure.json, disclosure.digest, requestId],
    ),
  );
  return { revisionDigest: proposal.digest };
};

const createReleasedSpellingGrant = async (harness: Harness) => {
  const id = await createGrant(
    harness,
    document({ expiry: { kind: 'at', expiresAt: releasedExpiryInstant } }),
  );
  const stored = await query(
    harness,
    'SELECT document_json FROM stendar_authority_standing_authorizations WHERE id = ?',
    [id],
  );
  const released = respellStoredExpiry(String(stored[0]?.document_json));
  await write(harness, (context) =>
    harness.access.execute(
      context,
      'UPDATE stendar_authority_standing_authorizations SET document_json = ?, document_digest = ? WHERE id = ?',
      [released.json, released.digest, id],
    ),
  );
  return id;
};

const readAsAgent = (harness: Harness, requestId: string) =>
  Effect.runPromise(
    createControlChangeOwner({
      activeGrants: controlChangeActiveGrantReaders,
      proposalCompleters: {},
      resource: harness.resource,
      access: harness.access,
      clock: {
        wallClockNow: () => Effect.succeed(start),
        readCheckpoint: () => Effect.succeed({ status: 'trusted' as const }),
      },
      runtimeInstanceId: runtime,
      appendAudit: harness.append,
    }).read(agentPrincipal('agent-1'), requestId),
  );

describe('standing authorization records written by the released build', () => {
  it('refuses to accept a pending request the released build stored with an offset expiry while a grant with the same document is active', async () => {
    await withDatabase(async (harness) => {
      const standing = document({ expiry: { kind: 'at', expiresAt: releasedExpiryInstant } });
      const first = await createStandingRequest(harness, standing, 'idem-standing-1');
      await decideRequest(harness, first, 'accepted');
      const second = await createStandingRequest(harness, standing, 'idem-standing-2');
      await respellStoredRequest(harness, second.id, respellStoredExpiry);
      const released = await readAsAgent(harness, second.id);
      if (released.kind !== 'visible') throw new Error('expected the released request');

      const decided = await decideRequest(harness, released.request, 'accepted');

      expect(decided).toEqual({
        kind: 'action_stale',
        request: matching.objectContaining({ id: second.id, state: 'pending' }),
      });
      expect((await grantRows(harness)).map((row) => row.accepted_request_id)).toEqual([first.id]);
    });
  });

  it('counts a grant accepted from a pending request the released build stored with an offset expiry as a twin of the same document', async () => {
    await withDatabase(async (harness) => {
      const standing = document({ expiry: { kind: 'at', expiresAt: releasedExpiryInstant } });
      const first = await createStandingRequest(harness, standing, 'idem-standing-1');
      await respellStoredRequest(harness, first.id, respellStoredExpiry);
      const released = await readAsAgent(harness, first.id);
      if (released.kind !== 'visible') throw new Error('expected the released request');
      await decideRequest(harness, released.request, 'accepted');
      const [grant] = await grantRows(harness);

      expect(await previewSameTerms(harness, standing)).toEqual({
        kind: 'previewed',
        sameTerms: { active: [grant?.id], pending: [], refusesWhileActive: true },
      });
    });
  });

  it('selects a grant whose stored document spells its expiry with an offset and no milliseconds, keeping that spelling', async () => {
    await withDatabase(async (harness) => {
      const id = await createReleasedSpellingGrant(harness);

      const selected = await select(harness, { coverageCutoff: 1 });

      expect({ id: selected?.id, expiry: selected?.document.expiry }).toEqual({
        id,
        expiry: { kind: 'at', expiresAt: releasedExpiry },
      });
    });
  });

  it('names a grant whose stored document spells its expiry with an offset as an active twin in a same-terms preview', async () => {
    await withDatabase(async (harness) => {
      const id = await createReleasedSpellingGrant(harness);

      expect(
        await previewSameTerms(
          harness,
          document({ expiry: { kind: 'at', expiresAt: releasedExpiryInstant } }),
        ),
      ).toEqual({
        kind: 'previewed',
        sameTerms: { active: [id], pending: [], refusesWhileActive: true },
      });
    });
  });

  it('refuses to accept a request for the document of an active grant whose stored document spells its expiry with an offset', async () => {
    await withDatabase(async (harness) => {
      const id = await createReleasedSpellingGrant(harness);
      const request = await createStandingRequest(
        harness,
        document({ expiry: { kind: 'at', expiresAt: releasedExpiryInstant } }),
      );

      const decided = await decideRequest(harness, request, 'accepted');

      expect(decided).toEqual({
        kind: 'action_stale',
        request: matching.objectContaining({ id: request.id, state: 'pending' }),
      });
      expect((await grantRows(harness)).map((row) => row.id)).toEqual([id]);
    });
  });

  it('reads a pending request whose stored proposal spells its expiry with an offset and no milliseconds, keeping that spelling', async () => {
    await withDatabase(async (harness) => {
      const request = await createStandingRequest(
        harness,
        document({ expiry: { kind: 'at', expiresAt: releasedExpiryInstant } }),
      );
      const released = await respellStoredRequest(harness, request.id, respellStoredExpiry);

      expect(await readAsAgent(harness, request.id)).toMatchObject({
        kind: 'visible',
        request: {
          id: request.id,
          revisionDigest: released.revisionDigest,
          proposal: { document: { expiry: { kind: 'at', expiresAt: releasedExpiry } } },
        },
      });
    });
  });

  it('reads a pending credential request whose stored proposal lists its scopes out of order, keeping that order', async () => {
    await withDatabase(async (harness) => {
      const request = await createAgentRequest(harness, {
        workspaceId: 'default',
        idempotencyKey: 'idem-credential',
        proposal: {
          kind: 'issue_credential',
          principalKind: 'agent',
          displayName: 'Agent',
          scopes: ['audit.read', 'books.read'],
          expiresAt: releasedExpiryInstant,
        },
      });
      const released = await respellStoredRequest(harness, request.id, (json) => {
        const value: unknown = JSON.parse(
          json.replace('["audit.read","books.read"]', '["books.read","audit.read"]'),
        );
        return { json: canonicalJsonStringify(value), digest: canonicalJsonSha256(value) };
      });

      expect(await readAsAgent(harness, request.id)).toMatchObject({
        kind: 'visible',
        request: {
          id: request.id,
          revisionDigest: released.revisionDigest,
          proposal: { scopes: ['books.read', 'audit.read'] },
        },
      });
    });
  });
});

describe('standing authorization selection', () => {
  it('never selects a grant created after the proposal coverage cutoff, even when it is the only match', async () => {
    await withDatabase(async (harness) => {
      await createGrant(harness, document({ subject: agentTwo }));
      const coverageCutoff = await maximumSequence(harness);
      expect(coverageCutoff).toBe(1);
      const later = await createGrant(harness, document());

      expect(await select(harness, { coverageCutoff })).toBeNull();
      expect((await select(harness, { coverageCutoff: 2 }))?.id).toBe(later);
    });
  });

  it('selects nothing at coverage cutoff 0 before any grant exists for the proposal', async () => {
    await withDatabase(async (harness) => {
      const coverageCutoff = await maximumSequence(harness);
      expect(coverageCutoff).toBe(0);
      await createGrant(harness, document());

      expect(await select(harness, { coverageCutoff })).toBeNull();
    });
  });

  it('never selects a revoked grant, and the commitment check reports it revoked', async () => {
    await withDatabase(async (harness) => {
      const id = await createGrant(harness, document());
      expect((await select(harness, { coverageCutoff: 1 }))?.id).toBe(id);
      expect(await commitmentCheck(harness, id)).toEqual({ kind: 'valid' });

      expect(await revoke(harness, id, 1)).toEqual({ kind: 'revoked', id, version: 2 });

      expect(await select(harness, { coverageCutoff: 1 })).toBeNull();
      expect(await commitmentCheck(harness, id)).toEqual({ kind: 'revoked' });
    });
  });

  it('never selects a grant at or past its expiry, and the commitment check reports it expired', async () => {
    await withDatabase(async (harness) => {
      const expiresAt = start + 60_000;
      const id = await createGrant(
        harness,
        document({ expiry: { kind: 'at', expiresAt: iso(expiresAt) } }),
      );
      expect((await select(harness, { coverageCutoff: 1, now: expiresAt - 1 }))?.id).toBe(id);
      expect(await commitmentCheck(harness, id, { now: expiresAt - 1 })).toEqual({
        kind: 'valid',
      });

      expect(await select(harness, { coverageCutoff: 1, now: expiresAt })).toBeNull();
      expect(await commitmentCheck(harness, id, { now: expiresAt })).toEqual({ kind: 'expired' });
    });
  });

  it('does not select a grant whose remaining notional net of an active reservation is below the worst case', async () => {
    await withDatabase(async (harness) => {
      const standing = document();
      const id = await createGrant(harness, standing);
      expect((await reserveForGrant(harness, actionA, id, standing, '6')).kind).toBe('reserved');

      expect(
        await select(harness, { coverageCutoff: 1, facts: facts({ worstCaseNotional: '5' }) }),
      ).toBeNull();
      expect(
        (await select(harness, { coverageCutoff: 1, facts: facts({ worstCaseNotional: '4' }) }))
          ?.id,
      ).toBe(id);
    });
  });

  it("does not count the excluded action's own reservation against the grant it already holds", async () => {
    await withDatabase(async (harness) => {
      const standing = document();
      const id = await createGrant(harness, standing);
      await reserveForGrant(harness, actionA, id, standing, '6');

      expect(
        (
          await select(harness, {
            coverageCutoff: 1,
            facts: facts({ worstCaseNotional: '6' }),
            excludeActionId: actionA,
          })
        )?.id,
      ).toBe(id);
      expect(
        await select(harness, {
          coverageCutoff: 1,
          facts: facts({ worstCaseNotional: '6' }),
          excludeActionId: actionB,
        }),
      ).toBeNull();
    });
  });

  it('does not select a grant whose rolling notional is already spent past its bound, even for a zero-notional action, and still selects one spent exactly to its bound', async () => {
    await withDatabase(async (harness) => {
      const standing = document();
      const spent = async (actionId: string, id: StandingAuthorizationId, notional: string) =>
        write(harness, (context) => {
          const { access } = harness;
          const recordedAt = iso(start);
          const { capacity } = grantCapacityRequest({
            grant: { id, document: standing },
            facts: facts(),
          });
          reserveCapacity(context, {
            access,
            actionId,
            requests: [{ capacity, notional: parseDecimal('0'), count: 0 }],
            now: start,
            recordedAt,
          });
          return commitActualUsage(context, {
            access,
            actionId,
            actual: { notional: parseDecimal(notional), count: 0 },
            recordedAt,
          });
        });
      const overspent = await createGrant(harness, standing);
      await spent(actionA, overspent, '10.01');
      expect(
        await select(harness, { coverageCutoff: 1, facts: facts({ worstCaseNotional: '0' }) }),
      ).toBeNull();

      const exhausted = await createGrant(harness, document({ subject: agentTwo }));
      await spent(actionB, exhausted, '10');
      expect(
        (
          await select(harness, {
            coverageCutoff: 2,
            proposer: agentTwo,
            facts: facts({ worstCaseNotional: '0' }),
          })
        )?.id,
      ).toBe(exhausted);
    });
  });

  it('does not select a grant whose rolling count is used up by active reservations', async () => {
    await withDatabase(async (harness) => {
      const standing = document({
        rollingNotional: { kind: 'unbounded' },
        rollingCount: { kind: 'bounded', count: 1, windowMilliseconds: day },
      });
      const id = await createGrant(harness, standing);
      expect((await select(harness, { coverageCutoff: 1 }))?.id).toBe(id);
      await reserveForGrant(harness, actionA, id, standing, '1');

      expect(await select(harness, { coverageCutoff: 1 })).toBeNull();
    });
  });

  it('selects the grant with fewer wildcards over a broader matching grant and falls back to the broader one when it is excluded', async () => {
    await withDatabase(async (harness) => {
      const broad = await createGrant(harness, document({ accounts: { kind: 'any' } }));
      const narrow = await createGrant(harness, document());

      expect((await select(harness, { coverageCutoff: 2 }))?.id).toBe(narrow);
      expect((await select(harness, { coverageCutoff: 2, excludeIds: [narrow] }))?.id).toBe(broad);
    });
  });

  it("never selects another principal's grant for a proposer", async () => {
    await withDatabase(async (harness) => {
      await createGrant(harness, document({ subject: agentTwo }));

      expect(await select(harness, { coverageCutoff: 1 })).toBeNull();
    });
  });

  it('rejects a coverage cutoff that is negative, fractional, or not finite', async () => {
    await withDatabase(async (harness) => {
      await createGrant(harness, document());
      for (const coverageCutoff of [-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY]) {
        const result = await Effect.runPromise(
          Effect.result(
            harness.resource.read((context) =>
              Effect.try({
                try: () =>
                  selectStandingAuthorization(context, {
                    access: harness.access,
                    facts: facts(),
                    proposer: agentOne,
                    coverageCutoff,
                    now: start,
                    excludeIds: [],
                  }),
                catch: (cause) => cause,
              }),
            ),
          ),
        );
        if (result._tag !== 'Failure') throw new Error(`expected cutoff ${coverageCutoff} to fail`);
        expect(result.failure).toBeInstanceOf(TypeError);
      }
    });
  });

  it('builds the reservation request from the facts and only the bounded rolling sides of the grant', () => {
    const id = standingAuthorizationId(`sta_${'1'.repeat(32)}`);
    expect(
      grantCapacityRequest({
        grant: { id, document: document() },
        facts: facts({ worstCaseNotional: '5.25', count: 1 }),
      }),
    ).toEqual({
      capacity: { kind: 'standing_authorization', ref: id },
      notional: '5.25',
      count: 1,
      notionalLimit: { limit: '10', windowMilliseconds: day },
      countLimit: { limit: 5, windowMilliseconds: day },
    });
    expect(
      grantCapacityRequest({
        grant: {
          id,
          document: document({
            rollingNotional: { kind: 'unbounded' },
            rollingCount: { kind: 'unbounded' },
          }),
        },
        facts: facts({ worstCaseNotional: '5.25', count: 1 }),
      }),
    ).toEqual({
      capacity: { kind: 'standing_authorization', ref: id },
      notional: '5.25',
      count: 1,
    });
  });
});

describe('standing authorization commitment check', () => {
  it('reports version_changed for an active grant whose version differs from the selected version', async () => {
    await withDatabase(async (harness) => {
      const id = await createGrant(harness, document());

      expect(await commitmentCheck(harness, id, { version: 2 })).toEqual({
        kind: 'version_changed',
      });
    });
  });

  it('reports no_match when the facts fall outside the grant or the grant does not exist', async () => {
    await withDatabase(async (harness) => {
      const id = await createGrant(harness, document());

      expect(
        await commitmentCheck(harness, id, { facts: facts({ accountId: 'venue-account-2' }) }),
      ).toEqual({ kind: 'no_match' });
      expect(await commitmentCheck(harness, unknownGrant)).toEqual({ kind: 'no_match' });
    });
  });
});

describe('standing authorization revocation', () => {
  it('commits the revocation and its audit record in the workspace of the grant together', async () => {
    await withDatabase(async (harness) => {
      const id = await createGrant(harness, document({ workspaceId: 'workspace-beta' }));
      const auditBefore = (await auditRows(harness)).length;

      expect(await revoke(harness, id, 1)).toEqual({ kind: 'revoked', id, version: 2 });

      expect(await grantRows(harness)).toMatchObject([
        {
          id,
          version: 2,
          status: 'revoked',
          revoked_at: iso(start + 1_000),
          revoked_by_human_id: 'human-1',
        },
      ]);
      const audit = (await auditRows(harness)).slice(auditBefore);
      expect(audit).toEqual([
        {
          scope: 'workspace-beta',
          event_type: 'authority.standing-authorization.revoke',
          evidence_json: matching.any(String),
          actor_id: 'human-1',
        },
      ]);
      expect(JSON.parse(String(audit[0]?.evidence_json))).toEqual({
        standingAuthorizationId: id,
        version: 2,
        stendarAttribution: { actorId: 'human-1', subjectCredentialIds: [] },
      });
    });
  });

  it('writes neither the revocation nor an audit record when the audit append fails', async () => {
    await withDatabase(async (harness) => {
      const id = await createGrant(harness, document());
      const auditBefore = await auditRows(harness);
      await injectFault(
        harness,
        "CREATE TRIGGER fail_audit_insert BEFORE INSERT ON stendar_audit_records BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END",
      );

      const result = await attemptWrite(harness, (context) =>
        revokeStandingAuthorization(context, {
          access: harness.access,
          id,
          expectedVersion: 1,
          humanId: enrolledHuman,
          recordedAt: iso(start + 1_000),
          appendAudit: harness.append,
        }),
      );

      expect(result._tag).toBe('Failure');
      expect(await grantRows(harness)).toMatchObject([
        { id, version: 1, status: 'active', revoked_at: null, revoked_by_human_id: null },
      ]);
      expect(await auditRows(harness)).toEqual(auditBefore);
      expect((await select(harness, { coverageCutoff: 1 }))?.id).toBe(id);
    });
  });

  it('writes neither the revocation nor an audit record when the expected version is stale', async () => {
    await withDatabase(async (harness) => {
      const id = await createGrant(harness, document());
      const auditBefore = await auditRows(harness);

      expect(await revoke(harness, id, 2)).toEqual({ kind: 'version_conflict', version: 1 });

      expect(await grantRows(harness)).toMatchObject([{ id, version: 1, status: 'active' }]);
      expect(await auditRows(harness)).toEqual(auditBefore);
    });
  });

  it('reports an already revoked grant and an unknown grant without writing', async () => {
    await withDatabase(async (harness) => {
      const id = await createGrant(harness, document());
      await revoke(harness, id, 1);
      const rowsBefore = await grantRows(harness);
      const auditBefore = await auditRows(harness);

      expect(await revoke(harness, id, 2)).toEqual({ kind: 'already_revoked', version: 2 });
      expect(await revoke(harness, unknownGrant, 1)).toEqual({ kind: 'unknown' });

      expect(await grantRows(harness)).toEqual(rowsBefore);
      expect(await auditRows(harness)).toEqual(auditBefore);
    });
  });
});

describe('standing authorization listing', () => {
  it('lists only the grants whose subject is the calling agent, and every grant in the workspace for the human, newest first', async () => {
    await withDatabase(async (harness) => {
      const own = await createGrant(harness, document());
      const other = await createGrant(harness, document({ subject: agentTwo }));
      const automation = await createGrant(
        harness,
        document({ subject: { principalKind: 'automation', principalId: 'automation-1' } }),
      );
      await createGrant(harness, document({ subject: agentTwo, workspaceId: 'other' }));

      const list = (
        principal: Parameters<typeof listStandingAuthorizationsForPrincipal>[1]['principal'],
      ) =>
        read(
          harness,
          (context) =>
            listStandingAuthorizationsForPrincipal(context, {
              access: harness.access,
              principal,
              now: start,
              beforeSequence: null,
              limit: 100,
            }).grants,
        );

      expect((await list(agentPrincipal('agent-1'))).map((entry) => entry.id)).toEqual([own]);
      expect((await list(agentPrincipal('agent-3'))).map((entry) => entry.id)).toEqual([]);
      expect((await list(harness.principal)).map((entry) => entry.id)).toEqual([
        automation,
        other,
        own,
      ]);
    });
  });

  it('returns a non-human credential only grants for its subject inside its credential workspace', async () => {
    await withDatabase(async (harness) => {
      const ownStanding = document();
      const foreignStanding = document({ workspaceId: 'other' });
      const own = await createGrant(harness, ownStanding);
      const foreign = await createGrant(harness, foreignStanding);
      await reserveForGrant(harness, actionB, foreign, foreignStanding, '7');

      const list = (workspaceId: string) =>
        read(
          harness,
          (context) =>
            listStandingAuthorizationsForPrincipal(context, {
              access: harness.access,
              principal: agentPrincipal('agent-1', workspaceId),
              now: start,
              beforeSequence: null,
              limit: 100,
            }).grants,
        );

      const inDefault = await list('default');
      const inOther = await list('other');

      expect(inDefault.map((entry) => entry.id)).toEqual([own]);
      expect(inDefault.map((entry) => entry.document.workspaceId)).toEqual(['default']);
      expect(inDefault.flatMap((entry) => entry.reservations)).toEqual([]);
      expect(inOther.map((entry) => entry.id)).toEqual([foreign]);
      expect(inOther.map((entry) => entry.document.workspaceId)).toEqual(['other']);
      expect(inOther.flatMap((entry) => entry.reservations)).toEqual([
        { actionId: actionB, notional: '7', count: 1 },
      ]);
    });
  });

  it('reports each grant newest first with its sequence, effective status, remaining capacity per bound, and active reservations', async () => {
    await withDatabase(async (harness) => {
      const standing = document();
      const active = await createGrant(harness, standing);
      const expiring = document({ expiry: { kind: 'at', expiresAt: iso(start) } });
      const expired = await createGrant(harness, expiring);
      const revokedStanding = document({ perActionNotional: { kind: 'bounded', amount: '50' } });
      const revoked = await createGrant(harness, revokedStanding);
      await revoke(harness, revoked, 1);
      await reserveForGrant(harness, actionA, active, standing, '6');

      const entries = await read(
        harness,
        (context) =>
          listStandingAuthorizationsForPrincipal(context, {
            access: harness.access,
            principal: agentPrincipal('agent-1'),
            now: start,
            beforeSequence: null,
            limit: 100,
          }).grants,
      );

      expect(entries).toEqual([
        {
          id: revoked,
          sequence: 3,
          version: 2,
          status: 'revoked',
          document: revokedStanding,
          remaining: {
            notional: { kind: 'bounded', amount: '10' },
            count: { kind: 'bounded', count: 5 },
          },
          reservations: [],
        },
        {
          id: expired,
          sequence: 2,
          version: 1,
          status: 'expired',
          document: expiring,
          remaining: {
            notional: { kind: 'bounded', amount: '10' },
            count: { kind: 'bounded', count: 5 },
          },
          reservations: [],
        },
        {
          id: active,
          sequence: 1,
          version: 1,
          status: 'active',
          document: standing,
          remaining: {
            notional: { kind: 'bounded', amount: '4' },
            count: { kind: 'bounded', count: 4 },
          },
          reservations: [{ actionId: actionA, notional: '6', count: 1 }],
        },
      ]);
    });
  });
});
