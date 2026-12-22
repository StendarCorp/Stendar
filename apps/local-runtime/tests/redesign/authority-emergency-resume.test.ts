import {
  ownerGrant,
  recordFixtureOwnerOn,
} from '../../../../control/tests/support/owner-decision.js';
import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect, Schema } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ACTIONS_PERSISTENCE_DEFINITIONS,
  createActionRecord,
  storePlan,
  transitionAction,
} from '@stendar/control/actions/assembly';
import {
  appendAuditRecord,
  makeAuditPersistence,
  AUDIT_PERSISTENCE_DEFINITIONS,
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
  createControlChangeOwner,
} from '@stendar/control/authority/control-changes/assembly';
import type { ControlChangeRequestV2 } from '@stendar/control/authority/control-changes';
import {
  CONTROL_CHANGE_DECIDE_OPERATION,
  decisionChallengeMaterial,
} from '@stendar/control/authority/decisions';
import { createDecisionOwner } from '@stendar/control/authority/decisions/assembly';
import type { EmergencyPrincipal, EmergencyScope } from '@stendar/control/authority/emergency';
import {
  EMERGENCY_PERSISTENCE_DEFINITIONS,
  EMERGENCY_RESUME_INDEX_PERSISTENCE_DEFINITIONS,
  configureSelfStop,
  listActiveRestrictions,
  listEmergencyGrants,
  revokeEmergencyGrants,
  recordStopEvent,
  resolveStopAuthority,
  resumeScope,
  type EmergencyEventAuthority,
} from '@stendar/control/authority/emergency/assembly';
import { POLICY_PERSISTENCE_DEFINITIONS } from '@stendar/control/authority/policy/assembly';
import {
  PROPOSAL_ASSIGNMENT_PERSISTENCE_DEFINITIONS,
  PROPOSAL_DECISION_TABLE_DEFINITIONS,
} from '@stendar/control/authority/proposals/assembly';
import { RESERVATION_PERSISTENCE_DEFINITIONS } from '@stendar/control/authority/reservations/assembly';
import { STANDING_AUTHORIZATION_PERSISTENCE_DEFINITIONS } from '@stendar/control/authority/standing-authorizations/assembly';
import { canonicalJsonBytes } from '@stendar/control/contracts';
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
import { LIFECYCLE_PERSISTENCE_DEFINITIONS } from '@stendar/control/lifecycle/assembly';
import {
  monotonicEpoch,
  type PassphraseDerivationResource,
  type ProductDatabaseResource,
  type TransactionContext,
  type TrustedClockResource,
} from '@stendar/control/resources';
import {
  initializeFreshSqliteProductDatabase,
  openSqliteProductDatabase,
} from '../../src/adapters/sqlite-product-database.js';
import { m3AcceptanceAppliers } from '../../src/exchange-lifecycle/assembly.js';
import { commitEnrolledPassphrase } from '../../../../control/tests/support/enrolled-passphrase.js';
import { matching } from '../../../../tests/matchers.js';
import { noActiveGrants } from '../../../../control/tests/support/control-change-no-active-grants.js';

const directories: string[] = [];
const secret = 'abcdefghijklmno';
const start = Date.UTC(2026, 9, 8);
const recordedAt = '2026-10-08T00:00:00.000Z';
const runtime = 'runtime-authority-emergency-resume';
const digest = 'ab'.repeat(32);
const enrolledHuman = humanId('human-1');
const human: EmergencyPrincipal = { principalKind: 'human', principalId: 'human-1' };
const restrictionsTable = 'stendar_authority_emergency_restrictions';
const settingsTable = 'stendar_authority_self_stop_settings';
const auditTable = 'stendar_audit_records';
const globalScope: EmergencyScope = { kind: 'global' };
const connectorA: EmergencyScope = { kind: 'connector', bindingId: 'binding-a' };
const connectorB: EmergencyScope = { kind: 'connector', bindingId: 'binding-b' };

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

const proposingAgent = NonHumanCredentialPrincipalContextSchema.parse({
  kind: 'non-human-credential',
  principalId: `nhp_${'1'.repeat(32)}`,
  principalKind: 'agent',
  credentialId: `ncr_${'1'.repeat(32)}`,
  expiresAt: '2027-01-01T00:00:00.000Z',
  revocationVersion: 1,
  workspaceId: 'default',
  scopes: ['actions:propose'],
});

const resumeIntentDigest = (scopeKey: string): string =>
  createHash('sha256').update(`{"event":"resume","scopeKey":"${scopeKey}"}`).digest('hex');

const rawPublicKey = (publicKey: KeyObject): Uint8Array => {
  const der = publicKey.export({ format: 'der', type: 'spki' });
  return new Uint8Array(der.subarray(der.length - 32));
};

const signBytes = (message: Uint8Array, privateKey: KeyObject): Uint8Array =>
  new Uint8Array(sign(null, Buffer.from(message), privateKey));

const failureText = (failure: unknown): string => {
  const parts: string[] = [];
  let current: unknown = failure;
  for (let depth = 0; depth < 6 && current instanceof Error; depth += 1) {
    parts.push(current.message, current.name);
    if ('_tag' in current) parts.push(String(current._tag));
    current = current.cause;
  }
  return parts.join(' ');
};

interface Harness {
  readonly resource: ProductDatabaseResource;
  readonly access: AuthorityPersistenceAccess;
  readonly sessions: HumanSessionService;
  readonly session: HumanSession;
  readonly privateKey: KeyObject;
  readonly principal: ReturnType<typeof HumanSessionPrincipalContextSchema.parse>;
  readonly append: (
    context: Parameters<typeof appendAuditRecord>[0],
    record: Parameters<typeof appendAuditRecord>[1]['record'],
  ) => void;
  readonly execute: (sql: string, parameters?: readonly unknown[]) => Promise<void>;
  readonly query: (
    sql: string,
    parameters?: readonly unknown[],
  ) => Promise<readonly Readonly<Record<string, unknown>>[]>;
}

const withDatabase = async <A>(run: (harness: Harness) => Promise<A>): Promise<A> => {
  const directory = mkdtempSync(join(tmpdir(), 'stendar-authority-emergency-resume-'));
  directories.push(directory);
  const databasePath = join(directory, 'product.sqlite');
  const clock: TrustedClockResource = {
    monotonicEpoch: () => Effect.succeed(monotonicEpoch('authority-emergency-resume-epoch')),
    monotonicNow: () => Effect.succeed(start),
    wallClockNow: () => Effect.succeed(start),
    withCheckpoint(observe) {
      return observe(() => this.readCheckpoint());
    },
    readCheckpoint: () =>
      Effect.succeed({
        wallClockMilliseconds: start,
        monotonicMilliseconds: start,
        monotonicEpoch: monotonicEpoch('authority-emergency-resume-epoch'),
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
        if (resource.kind !== 'healthy') throw new Error('expected healthy database');
        const access: AuthorityPersistenceAccess = {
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
              ...EMERGENCY_PERSISTENCE_DEFINITIONS,
              ...EMERGENCY_RESUME_INDEX_PERSISTENCE_DEFINITIONS,
              ...LIFECYCLE_PERSISTENCE_DEFINITIONS,
              ...ACTIONS_PERSISTENCE_DEFINITIONS,
              ...POLICY_PERSISTENCE_DEFINITIONS,
              ...STANDING_AUTHORIZATION_PERSISTENCE_DEFINITIONS,
              ...RESERVATION_PERSISTENCE_DEFINITIONS,
              ...PROPOSAL_ASSIGNMENT_PERSISTENCE_DEFINITIONS,
              ...PROPOSAL_DECISION_TABLE_DEFINITIONS,
            ]) {
              resource.writeTransaction(context).execute(definition.createStatement);
            }
            resource
              .writeTransaction(context)
              .execute(
                "INSERT INTO stendar_identity_humans (id, display_name, authority_state, authority_epoch, created_at) VALUES ('human-1', 'Avery', 'active', 1, '2026-10-08T00:00:00.000Z')",
              );
            recordFixtureOwnerOn(resource, context, 'human-1');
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
              attemptId: 'authority-emergency-resume-route',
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
        if (begun.kind !== 'challenge') {
          throw new Error(`expected authentication ${JSON.stringify(begun)}`);
        }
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
            execute: (sql, parameters) =>
              Effect.runPromise(
                resource.write((context) =>
                  Effect.sync(() => {
                    resource.writeTransaction(context).execute(sql, parameters);
                  }),
                ),
              ),
            query: (sql, parameters) =>
              Effect.runPromise(
                resource.read((context) =>
                  Effect.sync(() => resource.readTransaction(context).queryRows(sql, parameters)),
                ),
              ),
          }),
        );
      }),
    ),
  );
};

const ownerClock = {
  wallClockNow: () => Effect.succeed(start),
  readCheckpoint: () => Effect.succeed({ status: 'trusted' as const }),
};

const createRequest = async (
  harness: Harness,
  input: {
    readonly principal: unknown;
    readonly idempotencyKey: string;
    readonly proposal: unknown;
  },
): Promise<ControlChangeRequestV2> => {
  const ownerInput = {
    activeGrants: noActiveGrants,
    proposalCompleters: {},
    resource: harness.resource,
    access: harness.access,
    clock: ownerClock,
    runtimeInstanceId: runtime,
    appendAudit: harness.append,
  };
  const request = {
    principal: input.principal,
    body: {
      idempotencyKey: input.idempotencyKey,
      callerRequestId: `caller-${input.idempotencyKey}`,
      operationId: 'authority.control-change.create',
      operationContractDigest: digest,
      proposal: input.proposal,
    },
  };
  const result = await Effect.runPromise(createControlChangeOwner(ownerInput).create(request));
  if (result.kind !== 'accepted') throw new Error(`expected acceptance ${JSON.stringify(result)}`);
  return result.request;
};

const accept = async (harness: Harness, request: ControlChangeRequestV2) => {
  const decisions = createDecisionOwner({
    activeGrants: noActiveGrants,
    resource: harness.resource,
    sessions: harness.sessions,
    access: harness.access,
    credentials: createCredentialOwner({ access: harness.access, scopes: ['books.read'] }),
    clock: ownerClock,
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
    requestId: `begin-${request.id}`,
    clientTimestamp: recordedAt,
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
  if (begun.kind !== 'begun') throw new Error(`expected challenge ${JSON.stringify(begun)}`);
  const signature = signBytes(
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
  );
  const decided = await Effect.runPromise(
    decisions.decide({
      grant: ownerGrant('human-1', 'fixture.grant'),
      principal: harness.principal,
      requestId: request.id,
      sessionId: harness.session.sessionId,
      expectedRecordVersion: request.recordVersion,
      expectedRevisionDigest: request.revisionDigest,
      expectedAssignmentVersion: request.assignment?.version ?? 0,
      outcome: 'accepted',
      challengeId: begun.challengeId,
      challenge: begun.challenge,
      signature,
    }),
  );
  if (decided.kind !== 'decided') throw new Error(`expected decision ${JSON.stringify(decided)}`);
  return decided;
};

const read = <A>(harness: Harness, run: (context: TransactionContext) => A) =>
  Effect.runPromise(harness.resource.read((context) => Effect.sync(() => run(context))));

const write = <A>(harness: Harness, run: (context: TransactionContext) => A) =>
  Effect.runPromise(harness.resource.write((context) => Effect.sync(() => run(context))));

const acceptEmergencyAuthority = async (
  harness: Harness,
  idempotencyKey: string,
  capability: 'stop' | 'resume',
  scope: EmergencyScope,
) => {
  const request = await createRequest(harness, {
    principal: harness.principal,
    idempotencyKey,
    proposal: { kind: 'grant_emergency_authority', capability, scope },
  });
  await accept(harness, request);
  const grant = (
    await read(harness, (context) =>
      listEmergencyGrants(context, { access: harness.access, holderHumanId: enrolledHuman }),
    )
  ).find((candidate) => candidate.acceptedRequestId === request.id);
  if (grant === undefined) throw new Error('expected an emergency grant');
  return grant;
};

const issueAgentThroughControlChange = async (harness: Harness): Promise<EmergencyPrincipal> => {
  const request = await createRequest(harness, {
    principal: agent,
    idempotencyKey: 'idem-issue',
    proposal: {
      kind: 'issue_credential',
      principalKind: 'agent',
      displayName: 'Agent',
      scopes: ['books.read'],
      expiresAt: '2027-01-01T00:00:00.000Z',
    },
  });
  const decided = await accept(harness, request);
  if (decided.credentialId === null) throw new Error('expected an issued credential');
  const row = (
    await harness.query('SELECT principal_id FROM stendar_identity_credentials WHERE id = ?', [
      decided.credentialId,
    ])
  )[0];
  if (typeof row?.principal_id !== 'string') throw new Error('expected an issued principal');
  return { principalKind: 'agent', principalId: row.principal_id };
};

const seedAgentInWorkspace = (harness: Harness, principalId: string, workspace: string) =>
  write(harness, (context) => {
    harness.access.execute(
      context,
      "INSERT INTO stendar_identity_workspaces (id, state) VALUES (?, 'open') ON CONFLICT (id) DO NOTHING",
      [workspace],
    );
    harness.access.execute(
      context,
      'INSERT INTO stendar_identity_non_human_principals (id, kind, display_name, deciding_human_id, decision_reference, created_at, revocation_version, workspace_id) VALUES (?, ?, ?, ?, ?, ?, 1, ?)',
      [principalId, 'agent', 'Agent', enrolledHuman, 'decision-seeded', recordedAt, workspace],
    );
  });

const selfScopeOf = (principal: EmergencyPrincipal): EmergencyScope => {
  if (principal.principalKind === 'human') throw new Error('expected a non-human principal');
  return {
    kind: 'self',
    principalKind: principal.principalKind,
    principalId: principal.principalId,
  };
};

const stop = (
  harness: Harness,
  input: {
    readonly actor: EmergencyPrincipal;
    readonly scope: EmergencyScope;
    readonly authority: EmergencyEventAuthority;
    readonly idempotencyKey: string;
  },
) =>
  write(harness, (context) =>
    recordStopEvent(context, {
      access: harness.access,
      scope: input.scope,
      actor: input.actor,
      authority: input.authority,
      idempotency: {
        workspaceId: 'default',
        operationContractDigest: digest,
        idempotencyKey: input.idempotencyKey,
        callerRequestId: `caller-${input.idempotencyKey}`,
      },
      recordedAt,
    }),
  );

const resume = (
  harness: Harness,
  input: {
    readonly principal: EmergencyPrincipal;
    readonly scope: EmergencyScope;
    readonly idempotencyKey: string;
    readonly workspaceId?: string;
    readonly operationContractDigest?: string;
  },
) =>
  write(harness, (context) =>
    resumeScope(context, {
      access: harness.access,
      principal: input.principal,
      scope: input.scope,
      idempotency: {
        workspaceId: input.workspaceId ?? 'default',
        operationContractDigest: input.operationContractDigest ?? digest,
        idempotencyKey: input.idempotencyKey,
        callerRequestId: `caller-${input.idempotencyKey}`,
      },
      recordedAt,
      appendAudit: harness.append,
    }),
  );

const configure = (
  harness: Harness,
  input: {
    readonly principal: EmergencyPrincipal;
    readonly enabled: boolean;
    readonly expectedVersion: number;
  },
) =>
  write(harness, (context) => {
    const scope = selfScopeOf(input.principal);
    if (scope.kind !== 'self') throw new Error('expected a self scope');
    return configureSelfStop(context, {
      access: harness.access,
      humanId: enrolledHuman,
      principalKind: scope.principalKind,
      principalId: scope.principalId,
      enabled: input.enabled,
      expectedVersion: input.expectedVersion,
      recordedAt,
      appendAudit: harness.append,
    });
  });

const activeRestrictions = (harness: Harness) =>
  read(harness, (context) => listActiveRestrictions(context, { access: harness.access }));

const authorityOf = (harness: Harness, principal: EmergencyPrincipal) =>
  read(harness, (context) =>
    resolveStopAuthority(context, {
      access: harness.access,
      principal,
      scope: selfScopeOf(principal),
    }),
  );

const decodeEvidence = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Unknown));

const auditRecords = async (harness: Harness, eventType: string) =>
  (
    await harness.query(
      `SELECT id, scope, event_type, actor_id, evidence_json FROM ${auditTable} WHERE event_type = ? ORDER BY ordinal`,
      [eventType],
    )
  ).map((row) => ({
    id: row.id,
    scope: row.scope,
    eventType: row.event_type,
    actorId: row.actor_id,
    evidence:
      typeof row.evidence_json === 'string' ? decodeEvidence(JSON.parse(row.evidence_json)) : null,
  }));

const tableContents = async (harness: Harness) => {
  const names = (
    await harness.query("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
  ).flatMap((row) => (typeof row.name === 'string' ? [row.name] : []));
  const contents: Record<string, readonly Readonly<Record<string, unknown>>[]> = {};
  for (const name of names) {
    contents[name] = await harness.query(`SELECT * FROM "${name}"`);
  }
  return contents;
};

const outsideResumeWrites = (
  contents: Readonly<Record<string, readonly Readonly<Record<string, unknown>>[]>>,
) =>
  Object.fromEntries(
    Object.entries(contents).filter(
      ([name]) => name !== restrictionsTable && !name.startsWith('stendar_audit_'),
    ),
  );

const failureOf = (attempt: Promise<unknown>): Promise<string> =>
  attempt.then(
    (value) => `unexpected success ${JSON.stringify(value)}`,
    (failure: unknown) => failureText(failure),
  );

const seedStopCancelledAction = (harness: Harness) =>
  write(harness, (context) => {
    const plan = storePlan(context, {
      access: harness.access,
      plan: {
        principal: { kind: 'agent', id: proposingAgent.principalId },
        workspaceId: 'default',
        effectType: 'exchange',
        envelope: { side: 'buy', quantity: '10' },
        digest: createHash('sha256').update('{"quantity":"10","side":"buy"}').digest('hex'),
        effectFacts: {
          effectType: 'exchange',
          workspaceId: 'default',
          accountId: 'venue-account-1',
          instrumentIds: ['VTK-USD'],
          side: 'buy',
          executionPosture: 'verification_fixture',
          bindingId: 'binding-a',
          bindingRevision: 1,
          capabilityDigest: 'b'.repeat(64),
          recoveryStrength: 'conclusive_lookup',
          worstCaseNotional: '100.5',
          count: 1,
        },
        preview: { summary: 'buy 10' },
        executionPosture: 'verification_fixture',
        validUntil: '2026-10-08T00:15:00.000Z',
      },
      recordedAt,
    });
    const created = createActionRecord(context, {
      access: harness.access,
      plan,
      principal: proposingAgent,
      callerRequestId: 'propose-1',
      coverageCutoff: 0,
      acceptedPolicyRevision: 1,
      explanation: null,
      initial: {
        state: 'awaiting_approval',
        terminalCause: null,
        pendingReason: null,
        coverage: { kind: 'human_approval' },
      },
      recordedAt,
    });
    return transitionAction(context, {
      access: harness.access,
      actionId: created.record.id,
      expectedVersion: created.record.version,
      next: { state: 'cancelled', terminalCause: 'emergency_stop', pendingReason: null },
      recordedAt,
    });
  });

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('authority emergency resume', () => {
  it('returns unknown to an agent resuming its own stopped self scope and writes nothing', async () => {
    await withDatabase(async (harness) => {
      const issued = await issueAgentThroughControlChange(harness);
      const restriction = await stop(harness, {
        actor: issued,
        scope: selfScopeOf(issued),
        authority: { kind: 'derived_self_stop' },
        idempotencyKey: 'idem-self-stop',
      });
      const before = await tableContents(harness);
      expect(
        await resume(harness, {
          principal: issued,
          scope: selfScopeOf(issued),
          idempotencyKey: 'idem-self-resume',
        }),
      ).toStrictEqual({ kind: 'unknown' });
      expect(await tableContents(harness)).toStrictEqual(before);
      expect(await activeRestrictions(harness)).toStrictEqual([restriction]);
    });
  });

  it('returns forbidden to a human holding only a stop grant, and lifts the restriction once a resume grant covering the scope is accepted', async () => {
    await withDatabase(async (harness) => {
      const stopGrant = await acceptEmergencyAuthority(harness, 'idem-stop', 'stop', globalScope);
      const restriction = await stop(harness, {
        actor: human,
        scope: connectorA,
        authority: { kind: 'emergency_grant', grantId: stopGrant.id },
        idempotencyKey: 'idem-stop-a',
      });
      expect(
        await resume(harness, { principal: human, scope: connectorA, idempotencyKey: 'idem-r1' }),
      ).toStrictEqual({ kind: 'forbidden' });
      expect(await activeRestrictions(harness)).toStrictEqual([restriction]);
      const resumeGrant = await acceptEmergencyAuthority(
        harness,
        'idem-resume',
        'resume',
        globalScope,
      );
      expect(
        await resume(harness, { principal: human, scope: connectorA, idempotencyKey: 'idem-r2' }),
      ).toStrictEqual({
        kind: 'resumed',
        lifted: { newestIds: [restriction.id], count: 1 },
        resume: {
          id: matching.stringMatching(/^emr_[0-9a-f]{32}$/u),
          sequence: 2,
          event: 'resume',
          scope: connectorA,
          scopeKey: 'connector:binding-a',
          actor: human,
          authority: { kind: 'emergency_grant', grantId: resumeGrant.id },
          idempotency: {
            workspaceId: 'default',
            operationContractDigest: digest,
            idempotencyKey: 'idem-r2',
            intentDigest: resumeIntentDigest('connector:binding-a'),
            callerRequestId: 'caller-idem-r2',
          },
          recordedAt,
        },
      });
      expect(await activeRestrictions(harness)).toStrictEqual([]);
    });
  });

  it('returns forbidden to a human whose only resume grant covers another connector and keeps the scope restricted', async () => {
    await withDatabase(async (harness) => {
      const stopGrant = await acceptEmergencyAuthority(harness, 'idem-stop', 'stop', globalScope);
      await acceptEmergencyAuthority(harness, 'idem-resume-b', 'resume', connectorB);
      const restriction = await stop(harness, {
        actor: human,
        scope: connectorA,
        authority: { kind: 'emergency_grant', grantId: stopGrant.id },
        idempotencyKey: 'idem-stop-a',
      });
      expect(
        await resume(harness, { principal: human, scope: connectorA, idempotencyKey: 'idem-r' }),
      ).toStrictEqual({ kind: 'forbidden' });
      expect(await activeRestrictions(harness)).toStrictEqual([restriction]);
    });
  });

  it('commits only the resume event and its audit record, leaving every other authority and actions table, including the stop-cancelled action, unchanged', async () => {
    await withDatabase(async (harness) => {
      const stopGrant = await acceptEmergencyAuthority(harness, 'idem-stop', 'stop', globalScope);
      await acceptEmergencyAuthority(harness, 'idem-resume', 'resume', globalScope);
      const stopped = await stop(harness, {
        actor: human,
        scope: globalScope,
        authority: { kind: 'emergency_grant', grantId: stopGrant.id },
        idempotencyKey: 'idem-stop-global',
      });
      const cancelled = await seedStopCancelledAction(harness);
      const before = await tableContents(harness);
      expect(Object.keys(before)).toStrictEqual(
        matching.arrayContaining([
          'stendar_actions_plans',
          'stendar_actions_records',
          'stendar_actions_claims',
          'stendar_authority_reservations',
          'stendar_authority_usage',
          'stendar_authority_standing_authorizations',
          'stendar_authority_proposal_assignments',
          'stendar_authority_emergency_grants',
          settingsTable,
        ]),
      );
      expect(before.stendar_actions_records).toStrictEqual([
        matching.objectContaining({ id: cancelled.record.id, state: 'cancelled' }),
      ]);
      const resumed = await resume(harness, {
        principal: human,
        scope: globalScope,
        idempotencyKey: 'idem-resume-global',
      });
      if (resumed.kind !== 'resumed') throw new Error(`expected resume ${resumed.kind}`);
      const after = await tableContents(harness);
      expect(outsideResumeWrites(after)).toStrictEqual(outsideResumeWrites(before));
      expect(after[restrictionsTable]).toStrictEqual([
        ...(before[restrictionsTable] ?? []),
        matching.objectContaining({ id: resumed.resume.id, event: 'resume' }),
      ]);
      expect(after[auditTable]?.length).toBe((before[auditTable]?.length ?? 0) + 1);
      expect(await auditRecords(harness, 'authority.emergency.resume')).toStrictEqual([
        {
          id: `authority-emergency-resume-${resumed.resume.id}`,
          scope: 'default',
          eventType: 'authority.emergency.resume',
          actorId: 'human-1',
          evidence: {
            resumeId: resumed.resume.id,
            liftedRestrictionIds: [stopped.id],
            liftedRestrictionCount: 1,
            scopeKey: 'global',
            stendarAttribution: { actorId: 'human-1', subjectCredentialIds: [] },
          },
        },
      ]);
    });
  });

  it('lifts more stops of one scope than one audit record can name, naming the newest 100 and counting them all', async () => {
    await withDatabase(async (harness) => {
      await acceptEmergencyAuthority(harness, 'idem-resume', 'resume', globalScope);
      await seedAgentInWorkspace(harness, 'agent-beta', 'default');
      const agentBeta: EmergencyPrincipal = { principalKind: 'agent', principalId: 'agent-beta' };
      const scope = selfScopeOf(agentBeta);
      const stopIds = await write(harness, (context) =>
        Array.from(
          { length: 2_000 },
          (_, index) =>
            recordStopEvent(context, {
              access: harness.access,
              actor: agentBeta,
              scope,
              authority: { kind: 'derived_self_stop' },
              idempotency: {
                workspaceId: 'default',
                operationContractDigest: digest,
                idempotencyKey: `idem-stop-${String(index)}`,
                callerRequestId: `caller-stop-${String(index)}`,
              },
              recordedAt,
            }).id,
        ),
      );

      const resumed = await resume(harness, {
        principal: human,
        scope,
        idempotencyKey: 'idem-resume-self',
      });

      const newestIds = stopIds.slice(-100).reverse();
      expect(resumed).toMatchObject({ kind: 'resumed', lifted: { newestIds, count: 2_000 } });
      expect(await activeRestrictions(harness)).toStrictEqual([]);
      expect(await auditRecords(harness, 'authority.emergency.resume')).toMatchObject([
        { evidence: { liftedRestrictionIds: newestIds, liftedRestrictionCount: 2_000 } },
      ]);
    });
  }, 60_000);

  it('audits each resume in the workspace its scope belongs to: the resumed workspace, the workspace of the resumed agent, and the default workspace for a connector', async () => {
    await withDatabase(async (harness) => {
      const stopGrant = await acceptEmergencyAuthority(harness, 'idem-stop', 'stop', globalScope);
      await acceptEmergencyAuthority(harness, 'idem-resume', 'resume', globalScope);
      await seedAgentInWorkspace(harness, 'agent-beta', 'workspace-gamma');
      const scopes: readonly EmergencyScope[] = [
        { kind: 'workspace', workspaceId: 'workspace-beta' },
        { kind: 'self', principalKind: 'agent', principalId: 'agent-beta' },
        connectorA,
      ];
      for (const [index, scope] of scopes.entries()) {
        await stop(harness, {
          actor: human,
          scope,
          authority: { kind: 'emergency_grant', grantId: stopGrant.id },
          idempotencyKey: `idem-stop-${String(index)}`,
        });
        const resumed = await resume(harness, {
          principal: human,
          scope,
          idempotencyKey: `idem-resume-${String(index)}`,
        });
        if (resumed.kind !== 'resumed') throw new Error(`expected resume ${resumed.kind}`);
      }

      expect(
        (await auditRecords(harness, 'authority.emergency.resume')).map((record) => [
          record.evidence?.scopeKey,
          record.scope,
        ]),
      ).toStrictEqual([
        ['workspace:workspace-beta', 'workspace-beta'],
        ['self:agent:agent-beta', 'workspace-gamma'],
        ['connector:binding-a', 'default'],
      ]);
    });
  });

  it('refuses a global resume grant holder resuming the stopped self scope of a principal that no identity record knows with unknown, writing no resume event or audit record', async () => {
    await withDatabase(async (harness) => {
      const stopGrant = await acceptEmergencyAuthority(harness, 'idem-stop', 'stop', globalScope);
      await acceptEmergencyAuthority(harness, 'idem-resume', 'resume', globalScope);
      const scope: EmergencyScope = {
        kind: 'self',
        principalKind: 'agent',
        principalId: 'agent-unknown',
      };
      await stop(harness, {
        actor: human,
        scope,
        authority: { kind: 'emergency_grant', grantId: stopGrant.id },
        idempotencyKey: 'idem-stop-unknown',
      });
      const before = await tableContents(harness);

      const resumed = await resume(harness, {
        principal: human,
        scope,
        idempotencyKey: 'idem-resume-unknown',
      });

      expect(resumed).toStrictEqual({ kind: 'unknown' });
      expect(await tableContents(harness)).toStrictEqual(before);
    });
  });

  it('returns the first result for a replayed idempotency key and idempotency_conflict for that key with another scope, writing nothing for either', async () => {
    await withDatabase(async (harness) => {
      const stopGrant = await acceptEmergencyAuthority(harness, 'idem-stop', 'stop', globalScope);
      await acceptEmergencyAuthority(harness, 'idem-resume', 'resume', globalScope);
      for (const [scope, key] of [
        [connectorA, 'idem-stop-a'],
        [connectorB, 'idem-stop-b'],
      ] as const) {
        await stop(harness, {
          actor: human,
          scope,
          authority: { kind: 'emergency_grant', grantId: stopGrant.id },
          idempotencyKey: key,
        });
      }
      const first = await resume(harness, {
        principal: human,
        scope: connectorA,
        idempotencyKey: 'idem-resume-a',
      });
      expect(first.kind).toBe('resumed');
      const before = await tableContents(harness);
      expect(
        await resume(harness, {
          principal: human,
          scope: connectorA,
          idempotencyKey: 'idem-resume-a',
        }),
      ).toStrictEqual(first);
      expect(
        await resume(harness, {
          principal: human,
          scope: connectorB,
          idempotencyKey: 'idem-resume-a',
        }),
      ).toStrictEqual({ kind: 'idempotency_conflict' });
      expect(await tableContents(harness)).toStrictEqual(before);
    });
  });

  it('returns idempotency_conflict for a resume key repeated under a changed contract digest and writes nothing', async () => {
    await withDatabase(async (harness) => {
      const stopGrant = await acceptEmergencyAuthority(harness, 'idem-stop', 'stop', globalScope);
      await acceptEmergencyAuthority(harness, 'idem-resume', 'resume', globalScope);
      await stop(harness, {
        actor: human,
        scope: connectorA,
        authority: { kind: 'emergency_grant', grantId: stopGrant.id },
        idempotencyKey: 'idem-stop-a',
      });
      const first = await resume(harness, {
        principal: human,
        scope: connectorA,
        idempotencyKey: 'idem-resume-a',
      });
      expect(first.kind).toBe('resumed');
      const before = await tableContents(harness);

      expect(
        await resume(harness, {
          principal: human,
          scope: connectorA,
          idempotencyKey: 'idem-resume-a',
          operationContractDigest: 'ef'.repeat(32),
        }),
      ).toStrictEqual({ kind: 'idempotency_conflict' });
      expect(await tableContents(harness)).toStrictEqual(before);
    });
  });

  it('returns idempotency_conflict for a resume key repeated after a later stop of its scope, keeping that stop in force and writing nothing', async () => {
    await withDatabase(async (harness) => {
      const stopGrant = await acceptEmergencyAuthority(harness, 'idem-stop', 'stop', globalScope);
      await acceptEmergencyAuthority(harness, 'idem-resume', 'resume', globalScope);
      const stopAgain = (idempotencyKey: string) =>
        stop(harness, {
          actor: human,
          scope: connectorA,
          authority: { kind: 'emergency_grant', grantId: stopGrant.id },
          idempotencyKey,
        });
      await stopAgain('idem-stop-a1');
      const first = await resume(harness, {
        principal: human,
        scope: connectorA,
        idempotencyKey: 'idem-resume-a',
      });
      expect(first.kind).toBe('resumed');
      const restriction = await stopAgain('idem-stop-a2');
      const before = await tableContents(harness);

      expect(
        await resume(harness, {
          principal: human,
          scope: connectorA,
          idempotencyKey: 'idem-resume-a',
        }),
      ).toStrictEqual({ kind: 'idempotency_conflict' });
      expect(await tableContents(harness)).toStrictEqual(before);
      expect(await activeRestrictions(harness)).toStrictEqual([restriction]);
    });
  });

  it('returns resumed for a resume key repeated after a later stop that another key already lifted, leaving the scope resumed and writing nothing', async () => {
    await withDatabase(async (harness) => {
      const stopGrant = await acceptEmergencyAuthority(harness, 'idem-stop', 'stop', globalScope);
      await acceptEmergencyAuthority(harness, 'idem-resume', 'resume', globalScope);
      const stopAgain = (idempotencyKey: string) =>
        stop(harness, {
          actor: human,
          scope: connectorA,
          authority: { kind: 'emergency_grant', grantId: stopGrant.id },
          idempotencyKey,
        });
      await stopAgain('idem-stop-a1');
      const first = await resume(harness, {
        principal: human,
        scope: connectorA,
        idempotencyKey: 'idem-resume-a',
      });
      expect(first.kind).toBe('resumed');
      await stopAgain('idem-stop-a2');
      expect(
        (
          await resume(harness, {
            principal: human,
            scope: connectorA,
            idempotencyKey: 'idem-resume-b',
          })
        ).kind,
      ).toBe('resumed');
      const before = await tableContents(harness);

      expect(
        await resume(harness, {
          principal: human,
          scope: connectorA,
          idempotencyKey: 'idem-resume-a',
        }),
      ).toStrictEqual(first);
      expect(await tableContents(harness)).toStrictEqual(before);
      expect(await activeRestrictions(harness)).toStrictEqual([]);
    });
  });

  it('returns not_stopped for a scope that was never stopped, for a scope already resumed, and for a global scope while only a connector is stopped, writing nothing', async () => {
    await withDatabase(async (harness) => {
      const stopGrant = await acceptEmergencyAuthority(harness, 'idem-stop', 'stop', globalScope);
      await acceptEmergencyAuthority(harness, 'idem-resume', 'resume', globalScope);
      await stop(harness, {
        actor: human,
        scope: connectorA,
        authority: { kind: 'emergency_grant', grantId: stopGrant.id },
        idempotencyKey: 'idem-stop-a',
      });
      const restricted = await activeRestrictions(harness);
      const before = await tableContents(harness);
      expect(
        await resume(harness, { principal: human, scope: connectorB, idempotencyKey: 'idem-b' }),
      ).toStrictEqual({ kind: 'not_stopped' });
      expect(
        await resume(harness, { principal: human, scope: globalScope, idempotencyKey: 'idem-g' }),
      ).toStrictEqual({ kind: 'not_stopped' });
      expect(await tableContents(harness)).toStrictEqual(before);
      expect(await activeRestrictions(harness)).toStrictEqual(restricted);
      expect(
        (await resume(harness, { principal: human, scope: connectorA, idempotencyKey: 'idem-a1' }))
          .kind,
      ).toBe('resumed');
      const resumed = await tableContents(harness);
      expect(
        await resume(harness, { principal: human, scope: connectorA, idempotencyKey: 'idem-a2' }),
      ).toStrictEqual({ kind: 'not_stopped' });
      expect(await tableContents(harness)).toStrictEqual(resumed);
    });
  });

  it('keeps the scope restricted and records no resume event when a storage fault aborts the resume audit append', async () => {
    await withDatabase(async (harness) => {
      const stopGrant = await acceptEmergencyAuthority(harness, 'idem-stop', 'stop', globalScope);
      await acceptEmergencyAuthority(harness, 'idem-resume', 'resume', globalScope);
      const restriction = await stop(harness, {
        actor: human,
        scope: connectorA,
        authority: { kind: 'emergency_grant', grantId: stopGrant.id },
        idempotencyKey: 'idem-stop-a',
      });
      await harness.execute(
        `CREATE TRIGGER emergency_resume_audit_fault BEFORE INSERT ON ${auditTable} WHEN NEW.event_type = 'authority.emergency.resume' BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END`,
      );
      expect(
        await failureOf(
          resume(harness, { principal: human, scope: connectorA, idempotencyKey: 'idem-r' }),
        ),
      ).toContain('injected storage fault');
      expect(
        await harness.query(`SELECT id FROM ${restrictionsTable} WHERE event = 'resume'`),
      ).toStrictEqual([]);
      expect(await auditRecords(harness, 'authority.emergency.resume')).toStrictEqual([]);
      expect(await activeRestrictions(harness)).toStrictEqual([restriction]);
    });
  });
});

const revokeGrants = (
  harness: Harness,
  input: {
    readonly revoker: string;
    readonly capability: 'stop' | 'resume';
    readonly scope: EmergencyScope;
  },
) =>
  write(harness, (context) =>
    revokeEmergencyGrants(context, {
      access: harness.access,
      holderHumanId: enrolledHuman,
      capability: input.capability,
      scope: input.scope,
      humanId: humanId(input.revoker),
      workspaceId: 'default',
      recordedAt,
      appendAudit: harness.append,
    }),
  );

const grantStatuses = async (harness: Harness) =>
  (
    await read(harness, (context) =>
      listEmergencyGrants(context, { access: harness.access, holderHumanId: enrolledHuman }),
    )
  ).map((grant) => ({ id: grant.id, status: grant.status }));

describe('authority emergency grant revocation', () => {
  it('ends a resume grant that another human revokes, so its holder can no longer resume, and audits who revoked which grant', async () => {
    await withDatabase(async (harness) => {
      const stopGrant = await acceptEmergencyAuthority(harness, 'idem-stop', 'stop', globalScope);
      const resumeGrant = await acceptEmergencyAuthority(
        harness,
        'idem-resume',
        'resume',
        globalScope,
      );
      const restriction = await stop(harness, {
        actor: human,
        scope: connectorA,
        authority: { kind: 'emergency_grant', grantId: stopGrant.id },
        idempotencyKey: 'idem-stop-a',
      });
      expect(
        await revokeGrants(harness, {
          revoker: 'human-2',
          capability: 'resume',
          scope: globalScope,
        }),
      ).toStrictEqual({ kind: 'revoked', revokedCount: 1 });
      expect(
        await resume(harness, { principal: human, scope: connectorA, idempotencyKey: 'idem-r' }),
      ).toStrictEqual({ kind: 'forbidden' });
      expect(await activeRestrictions(harness)).toStrictEqual([restriction]);
      expect(await auditRecords(harness, 'authority.emergency.grant.revoke')).toStrictEqual([
        {
          id: `authority-emergency-grant-revoke-${resumeGrant.id}`,
          scope: 'default',
          eventType: 'authority.emergency.grant.revoke',
          actorId: 'human-2',
          evidence: {
            emergencyGrantId: resumeGrant.id,
            holderHumanId: 'human-1',
            capability: 'resume',
            scopeKey: 'global',
            stendarAttribution: { actorId: 'human-2', subjectCredentialIds: [] },
          },
        },
      ]);
    });
  });

  it('answers a repeated resume key with the recorded resume after its holder resume grant is revoked, writing nothing', async () => {
    await withDatabase(async (harness) => {
      const stopGrant = await acceptEmergencyAuthority(harness, 'idem-stop', 'stop', globalScope);
      await acceptEmergencyAuthority(harness, 'idem-resume', 'resume', globalScope);
      await stop(harness, {
        actor: human,
        scope: connectorA,
        authority: { kind: 'emergency_grant', grantId: stopGrant.id },
        idempotencyKey: 'idem-stop-a',
      });
      const first = await resume(harness, {
        principal: human,
        scope: connectorA,
        idempotencyKey: 'idem-resume-a',
      });
      expect(first.kind).toBe('resumed');
      await revokeGrants(harness, { revoker: 'human-2', capability: 'resume', scope: globalScope });
      const before = await tableContents(harness);
      expect(
        await resume(harness, {
          principal: human,
          scope: connectorA,
          idempotencyKey: 'idem-resume-a',
        }),
      ).toStrictEqual(first);
      expect(await tableContents(harness)).toStrictEqual(before);
    });
  });

  it('revokes only the grant with the named capability and scope, leaving the holder its other grants', async () => {
    await withDatabase(async (harness) => {
      const stopGrant = await acceptEmergencyAuthority(harness, 'idem-stop', 'stop', globalScope);
      const resumeA = await acceptEmergencyAuthority(
        harness,
        'idem-resume-a',
        'resume',
        connectorA,
      );
      const resumeB = await acceptEmergencyAuthority(
        harness,
        'idem-resume-b',
        'resume',
        connectorB,
      );
      await revokeGrants(harness, { revoker: 'human-1', capability: 'resume', scope: connectorA });
      expect(await grantStatuses(harness)).toStrictEqual([
        { id: stopGrant.id, status: 'active' },
        { id: resumeA.id, status: 'revoked' },
        { id: resumeB.id, status: 'active' },
      ]);
    });
  });

  it('answers none_active and writes nothing when the holder has no active grant with that capability and scope', async () => {
    await withDatabase(async (harness) => {
      await acceptEmergencyAuthority(harness, 'idem-stop', 'stop', globalScope);
      await revokeGrants(harness, { revoker: 'human-1', capability: 'stop', scope: globalScope });
      const before = await tableContents(harness);
      expect(
        await revokeGrants(harness, { revoker: 'human-1', capability: 'stop', scope: globalScope }),
      ).toStrictEqual({ kind: 'none_active' });
      expect(
        await revokeGrants(harness, {
          revoker: 'human-1',
          capability: 'resume',
          scope: globalScope,
        }),
      ).toStrictEqual({ kind: 'none_active' });
      expect(await tableContents(harness)).toStrictEqual(before);
    });
  });

  it('keeps the grant active when a storage fault aborts the revocation audit append', async () => {
    await withDatabase(async (harness) => {
      const resumeGrant = await acceptEmergencyAuthority(
        harness,
        'idem-resume',
        'resume',
        globalScope,
      );
      await harness.execute(
        `CREATE TRIGGER emergency_revoke_audit_fault BEFORE INSERT ON ${auditTable} WHEN NEW.event_type = 'authority.emergency.grant.revoke' BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END`,
      );
      expect(
        await failureOf(
          revokeGrants(harness, { revoker: 'human-1', capability: 'resume', scope: globalScope }),
        ),
      ).toContain('injected storage fault');
      expect(await grantStatuses(harness)).toStrictEqual([
        { id: resumeGrant.id, status: 'active' },
      ]);
    });
  });
});

describe('authority emergency self-stop settings', () => {
  it('withdraws derived self-stop from an agent after the human disables it and restores it after the human re-enables it, auditing each setting in the workspace of the agent', async () => {
    await withDatabase(async (harness) => {
      const issued = await issueAgentThroughControlChange(harness);
      expect(
        await configure(harness, { principal: issued, enabled: false, expectedVersion: 0 }),
      ).toStrictEqual({
        kind: 'set',
        setting: {
          principalKind: 'agent',
          principalId: issued.principalId,
          enabled: false,
          version: 1,
        },
      });
      expect(await authorityOf(harness, issued)).toStrictEqual({ kind: 'none' });
      expect(
        await configure(harness, { principal: issued, enabled: true, expectedVersion: 1 }),
      ).toStrictEqual({
        kind: 'set',
        setting: {
          principalKind: 'agent',
          principalId: issued.principalId,
          enabled: true,
          version: 2,
        },
      });
      expect(await authorityOf(harness, issued)).toStrictEqual({ kind: 'derived_self_stop' });
      expect(await auditRecords(harness, 'authority.emergency.self-stop.configure')).toStrictEqual(
        [
          { enabled: false, version: 1 },
          { enabled: true, version: 2 },
        ].map(({ enabled, version }) => ({
          id: `authority-emergency-self-stop-configure-agent-${issued.principalId}-${String(version)}`,
          scope: 'default',
          eventType: 'authority.emergency.self-stop.configure',
          actorId: 'human-1',
          evidence: {
            principalKind: 'agent',
            principalId: issued.principalId,
            enabled,
            version,
            stendarAttribution: { actorId: 'human-1', subjectCredentialIds: [] },
          },
        })),
      );
    });
  });

  it('returns version_conflict with the current setting for a stale expected version and writes nothing', async () => {
    await withDatabase(async (harness) => {
      const issued = await issueAgentThroughControlChange(harness);
      const before = await tableContents(harness);
      expect(
        await configure(harness, { principal: issued, enabled: false, expectedVersion: 1 }),
      ).toStrictEqual({
        kind: 'version_conflict',
        setting: {
          principalKind: 'agent',
          principalId: issued.principalId,
          enabled: true,
          version: 0,
        },
      });
      expect(await tableContents(harness)).toStrictEqual(before);
      await configure(harness, { principal: issued, enabled: false, expectedVersion: 0 });
      const disabled = await tableContents(harness);
      expect(
        await configure(harness, { principal: issued, enabled: true, expectedVersion: 0 }),
      ).toStrictEqual({
        kind: 'version_conflict',
        setting: {
          principalKind: 'agent',
          principalId: issued.principalId,
          enabled: false,
          version: 1,
        },
      });
      expect(await tableContents(harness)).toStrictEqual(disabled);
      expect(await authorityOf(harness, issued)).toStrictEqual({ kind: 'none' });
    });
  });

  it('audits a self-stop setting in the workspace of the agent it concerns, not the workspace of the human', async () => {
    await withDatabase(async (harness) => {
      await seedAgentInWorkspace(harness, 'agent-beta', 'workspace-beta');

      const result = await configure(harness, {
        principal: { principalKind: 'agent', principalId: 'agent-beta' },
        enabled: false,
        expectedVersion: 0,
      });

      expect(result).toMatchObject({ kind: 'set' });
      expect(
        (await auditRecords(harness, 'authority.emergency.self-stop.configure')).map(
          (record) => record.scope,
        ),
      ).toStrictEqual(['workspace-beta']);
    });
  });

  it('refuses a self-stop setting for a principal that no identity record knows with unknown and writes no setting and no audit record', async () => {
    await withDatabase(async (harness) => {
      const before = await tableContents(harness);

      const result = await configure(harness, {
        principal: { principalKind: 'agent', principalId: 'agent-unknown' },
        enabled: false,
        expectedVersion: 0,
      });

      expect(result).toStrictEqual({ kind: 'unknown' });
      expect(await tableContents(harness)).toStrictEqual(before);
    });
  });

  it('stores no setting and keeps derived self-stop when a storage fault aborts the setting audit append', async () => {
    await withDatabase(async (harness) => {
      const issued = await issueAgentThroughControlChange(harness);
      await harness.execute(
        `CREATE TRIGGER self_stop_audit_fault BEFORE INSERT ON ${auditTable} WHEN NEW.event_type = 'authority.emergency.self-stop.configure' BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END`,
      );
      expect(
        await failureOf(
          configure(harness, { principal: issued, enabled: false, expectedVersion: 0 }),
        ),
      ).toContain('injected storage fault');
      expect(await harness.query(`SELECT * FROM ${settingsTable}`)).toStrictEqual([]);
      expect(await authorityOf(harness, issued)).toStrictEqual({ kind: 'derived_self_stop' });
    });
  });
});
