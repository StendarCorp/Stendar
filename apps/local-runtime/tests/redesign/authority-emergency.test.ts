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
import { ACTIONS_PERSISTENCE_DEFINITIONS } from '@stendar/control/actions/assembly';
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
  CONTROL_CHANGE_V2_TABLES,
  createControlChangeOwner,
} from '@stendar/control/authority/control-changes/assembly';
import {
  CONTROL_CHANGE_SAME_TERMS_LIMIT,
  type ControlChangeRequestV2,
} from '@stendar/control/authority/control-changes';
import {
  CONTROL_CHANGE_DECIDE_OPERATION,
  decisionChallengeMaterial,
} from '@stendar/control/authority/decisions';
import { createDecisionOwner } from '@stendar/control/authority/decisions/assembly';
import type { EmergencyPrincipal, EmergencyScope } from '@stendar/control/authority/emergency';
import {
  EMERGENCY_PERSISTENCE_DEFINITIONS,
  EMERGENCY_RESUME_INDEX_PERSISTENCE_DEFINITIONS,
  EMERGENCY_STANDING_PERSISTENCE_DEFINITIONS,
  activeEmergencyGrantsWithTerms,
  listActiveStops,
  listActiveEmergencyGrants,
  lookupStopKey,
  readSelfStopSetting,
  recordStopEvent,
  resumeScope,
  stopHolding,
  resolveStopAuthority,
  type EmergencyEventAuthority,
  type EmergencyRestriction,
} from '@stendar/control/authority/emergency/assembly';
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
import {
  controlChangeActiveGrantReaders,
  m3AcceptanceAppliers,
} from '../../src/exchange-lifecycle/assembly.js';
import { commitEnrolledPassphrase } from '../../../../control/tests/support/enrolled-passphrase.js';
import { matching } from '../../../../tests/matchers.js';
import { noActiveGrants } from '../../../../control/tests/support/control-change-no-active-grants.js';
import { columnsOf } from '../../../../control/tests/support/stored-columns.js';

const directories: string[] = [];
const secret = 'abcdefghijklmno';
const start = Date.UTC(2026, 9, 8);
const recordedAt = '2026-10-08T00:00:00.000Z';
const runtime = 'runtime-authority-emergency';
const digest = 'ab'.repeat(32);
const otherDigest = 'cd'.repeat(32);
const enrolledHuman = humanId('human-1');
const human: EmergencyPrincipal = { principalKind: 'human', principalId: 'human-1' };
const restrictionsTable = 'stendar_authority_emergency_restrictions';
const grantsTable = 'stendar_authority_emergency_grants';
const settingsTable = 'stendar_authority_self_stop_settings';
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

const intentDigestFor = (scopeKey: string): string =>
  createHash('sha256').update(`{"scopeKey":"${scopeKey}"}`).digest('hex');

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
  const directory = mkdtempSync(join(tmpdir(), 'stendar-authority-emergency-'));
  directories.push(directory);
  const databasePath = join(directory, 'product.sqlite');
  const clock: TrustedClockResource = {
    monotonicEpoch: () => Effect.succeed(monotonicEpoch('authority-emergency-epoch')),
    monotonicNow: () => Effect.succeed(start),
    wallClockNow: () => Effect.succeed(start),
    withCheckpoint(observe) {
      return observe(() => this.readCheckpoint());
    },
    readCheckpoint: () =>
      Effect.succeed({
        wallClockMilliseconds: start,
        monotonicMilliseconds: start,
        monotonicEpoch: monotonicEpoch('authority-emergency-epoch'),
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
              ...ACTIONS_PERSISTENCE_DEFINITIONS,
            ]) {
              resource.writeTransaction(context).execute(definition.createStatement);
            }
            for (const { statements } of EMERGENCY_STANDING_PERSISTENCE_DEFINITIONS) {
              for (const statement of statements) {
                resource.writeTransaction(context).execute(statement);
              }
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
              attemptId: 'authority-emergency-route',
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
                  Effect.sync(() =>
                    columnsOf(resource.readTransaction(context).queryRows(sql, parameters)),
                  ),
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

const prepareAcceptance = async (harness: Harness, request: ControlChangeRequestV2) => {
  const decisions = createDecisionOwner({
    activeGrants: controlChangeActiveGrantReaders,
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
  return () =>
    Effect.runPromise(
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
};

const requestEmergencyAuthority = (
  harness: Harness,
  idempotencyKey: string,
  capability: 'stop' | 'resume',
  scope: EmergencyScope,
) =>
  createRequest(harness, {
    principal: harness.principal,
    idempotencyKey,
    proposal: { kind: 'grant_emergency_authority', capability, scope },
  });

const acceptEmergencyAuthority = async (
  harness: Harness,
  idempotencyKey: string,
  capability: 'stop' | 'resume',
  scope: EmergencyScope,
) => {
  const request = await requestEmergencyAuthority(harness, idempotencyKey, capability, scope);
  const decided = await (await prepareAcceptance(harness, request))();
  if (decided.kind !== 'decided') throw new Error(`expected decision ${JSON.stringify(decided)}`);
  const grant = (await grants(harness)).find(
    (candidate) => candidate.acceptedRequestId === request.id,
  );
  if (grant === undefined) throw new Error('expected an emergency grant');
  return { request, grant };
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
  const decided = await (await prepareAcceptance(harness, request))();
  if (decided.kind !== 'decided' || decided.credentialId === null) {
    throw new Error(`expected issuance ${JSON.stringify(decided)}`);
  }
  const row = (
    await harness.query('SELECT principal_id FROM stendar_identity_credentials WHERE id = ?', [
      decided.credentialId,
    ])
  )[0];
  if (typeof row?.principal_id !== 'string') throw new Error('expected an issued principal');
  return { principalKind: 'agent', principalId: row.principal_id };
};

const read = <A>(harness: Harness, run: (context: TransactionContext) => A) =>
  Effect.runPromise(harness.resource.read((context) => Effect.sync(() => run(context))));

const write = <A>(harness: Harness, run: (context: TransactionContext) => A) =>
  Effect.runPromise(harness.resource.write((context) => Effect.sync(() => run(context))));

const grants = async (harness: Harness) =>
  (
    await read(harness, (context) =>
      listActiveEmergencyGrants(context, { access: harness.access, holderHumanId: enrolledHuman }),
    )
  ).flatMap((grant) => (grant.kind === 'read' ? [grant.fact] : []));

const authorityOf = (harness: Harness, principal: EmergencyPrincipal, scope: EmergencyScope) =>
  read(harness, (context) =>
    resolveStopAuthority(context, { access: harness.access, principal, scope }),
  );

const stop = (
  harness: Harness,
  input: {
    readonly actor: EmergencyPrincipal;
    readonly scope: EmergencyScope;
    readonly authority: EmergencyEventAuthority;
    readonly idempotencyKey: string;
    readonly operationContractDigest?: string;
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
        operationContractDigest: input.operationContractDigest ?? digest,
        idempotencyKey: input.idempotencyKey,
        callerRequestId: `caller-${input.idempotencyKey}`,
      },
      recordedAt,
    }),
  );

const stopFor = (
  harness: Harness,
  subject: { readonly bindingId: string; readonly principal: EmergencyPrincipal },
) =>
  read(harness, (context) =>
    stopHolding(context, {
      access: harness.access,
      actionId: null,
      workspaceId: 'default',
      bindingId: subject.bindingId,
      ...subject.principal,
    }),
  );

const listed = (record: EmergencyRestriction) => ({
  id: record.id,
  scope: record.scope,
  scopeKey: record.scopeKey,
  record: { kind: 'read', fact: record },
});

const activeStops = (harness: Harness) =>
  read(harness, (context) => listActiveStops(context, { access: harness.access }));

const failureOf = (attempt: Promise<unknown>): Promise<string> =>
  attempt.then(
    (value) => `unexpected success ${JSON.stringify(value)}`,
    (failure: unknown) => failureText(failure),
  );

const emergencyRows = async (harness: Harness) => ({
  restrictions: await harness.query(`SELECT * FROM ${restrictionsTable}`),
  grants: await harness.query(`SELECT * FROM ${grantsTable}`),
  settings: await harness.query(`SELECT * FROM ${settingsTable}`),
});

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('authority emergency grants and stop authority', () => {
  it('gives the enrolled human stop authority at global scope only after a grant_emergency_authority request for it is accepted, as an active grant held by that human', async () => {
    await withDatabase(async (harness) => {
      expect(await authorityOf(harness, human, globalScope)).toStrictEqual({ kind: 'none' });
      const request = await requestEmergencyAuthority(harness, 'idem-stop', 'stop', globalScope);
      expect(await authorityOf(harness, human, globalScope)).toStrictEqual({ kind: 'none' });
      const decided = await (await prepareAcceptance(harness, request))();
      expect(decided.kind === 'decided' ? decided.request.state : decided.kind).toBe('accepted');
      const held = await grants(harness);
      expect(held).toStrictEqual([
        {
          id: matching.stringMatching(/^emg_[0-9a-f]{32}$/u),
          holderHumanId: 'human-1',
          capability: 'stop',
          scope: globalScope,
          scopeKey: 'global',
          acceptedRequestId: request.id,
          status: 'active',
          recordedAt,
        },
      ]);
      expect(await authorityOf(harness, human, globalScope)).toStrictEqual({
        kind: 'emergency_grant',
        grantId: held[0]?.id,
      });
    });
  });

  it('refuses to accept a second request for an emergency grant identical to an active one, leaving one grant and the second request pending', async () => {
    await withDatabase(async (harness) => {
      const { request: first } = await acceptEmergencyAuthority(
        harness,
        'idem-stop-1',
        'stop',
        connectorA,
      );
      const second = await requestEmergencyAuthority(harness, 'idem-stop-2', 'stop', connectorA);
      expect(second.id).not.toBe(first.id);

      const decided = await (await prepareAcceptance(harness, second))();

      expect(decided).toStrictEqual({
        kind: 'action_stale',
        request: matching.objectContaining({ id: second.id, state: 'pending' }),
      });
      expect((await grants(harness)).map((grant) => grant.acceptedRequestId)).toStrictEqual([
        first.id,
      ]);
    });
  });

  it('holds the active grants it reports for one holder, capability and scope to the bound it is asked for', async () => {
    await withDatabase(async (harness) => {
      for (let index = 0; index <= CONTROL_CHANGE_SAME_TERMS_LIMIT; index += 1) {
        const suffix = index.toString(16).padStart(32, '0');
        await harness.execute(
          `INSERT INTO ${grantsTable} (id, holder_human_id, capability, scope_kind, scope_key, scope_json, accepted_request_id, status, recorded_at) VALUES (?, 'human-1', 'stop', 'connector', 'connector:binding-a', ?, ?, 'active', ?)`,
          [`emg_${suffix}`, JSON.stringify(connectorA), `ccr_${suffix}`, recordedAt],
        );
      }

      const found = await read(harness, (context) =>
        activeEmergencyGrantsWithTerms(context, {
          access: harness.access,
          holderHumanId: 'human-1',
          capability: 'stop',
          scope: connectorA,
          limit: CONTROL_CHANGE_SAME_TERMS_LIMIT,
        }),
      );

      expect(found.length).toBe(CONTROL_CHANGE_SAME_TERMS_LIMIT);
    });
  });

  it('gives no stop authority over a connector through a resume grant or a stop grant for another connector', async () => {
    await withDatabase(async (harness) => {
      await acceptEmergencyAuthority(harness, 'idem-resume', 'resume', globalScope);
      const { grant } = await acceptEmergencyAuthority(harness, 'idem-stop-a', 'stop', connectorA);
      expect(await authorityOf(harness, human, connectorB)).toStrictEqual({ kind: 'none' });
      expect(await authorityOf(harness, human, globalScope)).toStrictEqual({ kind: 'none' });
      expect(await authorityOf(harness, human, connectorA)).toStrictEqual({
        kind: 'emergency_grant',
        grantId: grant.id,
      });
    });
  });

  it('fails the acceptance and leaves no grant, decision, or decision audit record when a storage fault aborts the grant insert', async () => {
    await withDatabase(async (harness) => {
      const request = await requestEmergencyAuthority(harness, 'idem-fault', 'stop', globalScope);
      await harness.execute(
        `CREATE TRIGGER emergency_grant_insert_fault BEFORE INSERT ON ${grantsTable} BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END`,
      );
      const decide = await prepareAcceptance(harness, request);
      expect(await failureOf(decide())).toContain('injected storage fault');
      expect(await harness.query(`SELECT * FROM ${grantsTable}`)).toStrictEqual([]);
      expect(
        await harness.query(`SELECT request_id FROM ${CONTROL_CHANGE_V2_TABLES.decisions}`),
      ).toStrictEqual([]);
      expect(
        await harness.query(
          "SELECT event_type FROM stendar_audit_records WHERE event_type = 'authority.control-change.decide'",
        ),
      ).toStrictEqual([]);
      expect(
        (
          await harness.query(
            `SELECT state FROM ${CONTROL_CHANGE_V2_TABLES.requests} WHERE id = ?`,
            [request.id],
          )
        )[0]?.state,
      ).toBe('pending');
      expect(await authorityOf(harness, human, globalScope)).toStrictEqual({ kind: 'none' });
    });
  });

  it('audits each accepted emergency grant in the workspace its scope belongs to, and a self scope of an unknown principal in the requesting workspace', async () => {
    await withDatabase(async (harness) => {
      await harness.execute(
        "INSERT INTO stendar_identity_workspaces (id, state) VALUES ('workspace-gamma', 'open')",
      );
      await harness.execute(
        "INSERT INTO stendar_identity_non_human_principals (id, kind, display_name, deciding_human_id, decision_reference, created_at, revocation_version, workspace_id) VALUES ('agent-gamma', 'agent', 'Agent', 'human-1', 'decision-seeded', ?, 1, 'workspace-gamma')",
        [recordedAt],
      );
      const cases: readonly {
        readonly scope: EmergencyScope;
        readonly scopeKey: string;
        readonly workspace: string;
      }[] = [
        {
          scope: { kind: 'workspace', workspaceId: 'workspace-beta' },
          scopeKey: 'workspace:workspace-beta',
          workspace: 'workspace-beta',
        },
        {
          scope: { kind: 'self', principalKind: 'agent', principalId: 'agent-gamma' },
          scopeKey: 'self:agent:agent-gamma',
          workspace: 'workspace-gamma',
        },
        {
          scope: { kind: 'self', principalKind: 'agent', principalId: 'agent-unknown' },
          scopeKey: 'self:agent:agent-unknown',
          workspace: 'default',
        },
        { scope: connectorA, scopeKey: 'connector:binding-a', workspace: 'default' },
        { scope: globalScope, scopeKey: 'global', workspace: 'default' },
      ];
      const expected = [];
      for (const [index, entry] of cases.entries()) {
        const { request, grant } = await acceptEmergencyAuthority(
          harness,
          `idem-audit-${String(index)}`,
          'stop',
          entry.scope,
        );
        expected.push({
          scope: entry.workspace,
          actor_id: 'human-1',
          evidence_json: {
            requestId: request.id,
            emergencyGrantId: grant.id,
            capability: 'stop',
            scopeKey: entry.scopeKey,
            stendarAttribution: { actorId: 'human-1', subjectCredentialIds: [] },
          },
        });
      }

      expect(
        (
          await harness.query(
            "SELECT scope, actor_id, evidence_json FROM stendar_audit_records WHERE event_type = 'authority.emergency.grant' ORDER BY ordinal",
          )
        ).map(
          (row): Record<string, unknown> => ({
            ...row,
            evidence_json: JSON.parse(String(row.evidence_json)),
          }),
        ),
      ).toStrictEqual(expected);
    });
  });

  it('fails the acceptance and leaves every row unchanged when the grant audit append fails', async () => {
    await withDatabase(async (harness) => {
      const request = await requestEmergencyAuthority(
        harness,
        'idem-audit-fault',
        'stop',
        globalScope,
      );
      await harness.execute(
        "CREATE TRIGGER emergency_grant_audit_fault BEFORE INSERT ON stendar_audit_records WHEN NEW.event_type = 'authority.emergency.grant' BEGIN SELECT RAISE(ABORT, 'injected audit fault'); END",
      );
      const decide = await prepareAcceptance(harness, request);
      const before = {
        emergency: await emergencyRows(harness),
        decisions: await harness.query(`SELECT * FROM ${CONTROL_CHANGE_V2_TABLES.decisions}`),
        requests: await harness.query(`SELECT * FROM ${CONTROL_CHANGE_V2_TABLES.requests}`),
        audit: await harness.query('SELECT * FROM stendar_audit_records'),
      };
      expect(await failureOf(decide())).toContain('injected audit fault');
      expect({
        emergency: await emergencyRows(harness),
        decisions: await harness.query(`SELECT * FROM ${CONTROL_CHANGE_V2_TABLES.decisions}`),
        requests: await harness.query(`SELECT * FROM ${CONTROL_CHANGE_V2_TABLES.requests}`),
        audit: await harness.query('SELECT * FROM stendar_audit_records'),
      }).toStrictEqual(before);
      expect(await authorityOf(harness, human, globalScope)).toStrictEqual({ kind: 'none' });
    });
  });

  it('gives a credential issued through the M2 path derived self-stop over its own self scope and none over its workspace or another principal, with no emergency row written', async () => {
    await withDatabase(async (harness) => {
      const issued = await issueAgentThroughControlChange(harness);
      expect(
        await authorityOf(harness, issued, {
          kind: 'self',
          principalKind: 'agent',
          principalId: issued.principalId,
        }),
      ).toStrictEqual({ kind: 'derived_self_stop' });
      expect(
        await authorityOf(harness, issued, { kind: 'workspace', workspaceId: 'default' }),
      ).toStrictEqual({ kind: 'none' });
      expect(
        await authorityOf(harness, issued, {
          kind: 'self',
          principalKind: 'agent',
          principalId: 'agent-other',
        }),
      ).toStrictEqual({ kind: 'none' });
      expect(await emergencyRows(harness)).toStrictEqual({
        restrictions: [],
        grants: [],
        settings: [],
      });
    });
  });

  it('withholds derived self-stop from a principal whose stored self-stop setting is disabled', async () => {
    await withDatabase(async (harness) => {
      const issued = await issueAgentThroughControlChange(harness);
      const settingFor = () =>
        read(harness, (context) =>
          readSelfStopSetting(context, {
            access: harness.access,
            principalKind: 'agent',
            principalId: issued.principalId,
          }),
        );
      expect(await settingFor()).toStrictEqual({ kind: 'default', enabled: true });
      await harness.execute(
        `INSERT INTO ${settingsTable} (principal_kind, principal_id, enabled, version, set_by_human_id, recorded_at) VALUES ('agent', ?, 0, 1, 'human-1', ?)`,
        [issued.principalId, recordedAt],
      );
      expect(await settingFor()).toStrictEqual({
        kind: 'stored',
        enabled: false,
        version: 1,
        setByHumanId: 'human-1',
        recordedAt,
      });
      expect(
        await authorityOf(harness, issued, {
          kind: 'self',
          principalKind: 'agent',
          principalId: issued.principalId,
        }),
      ).toStrictEqual({ kind: 'none' });
    });
  });

  it('lets a workspace stop grant cover the self scope of a principal issued in that workspace and not of a principal that was never issued', async () => {
    await withDatabase(async (harness) => {
      const issued = await issueAgentThroughControlChange(harness);
      const { grant } = await acceptEmergencyAuthority(harness, 'idem-workspace', 'stop', {
        kind: 'workspace',
        workspaceId: 'default',
      });
      expect(
        await authorityOf(harness, human, {
          kind: 'self',
          principalKind: 'agent',
          principalId: issued.principalId,
        }),
      ).toStrictEqual({ kind: 'emergency_grant', grantId: grant.id });
      expect(
        await authorityOf(harness, human, {
          kind: 'self',
          principalKind: 'agent',
          principalId: 'agent-never-issued',
        }),
      ).toStrictEqual({ kind: 'none' });
    });
  });

  it('lets an active global stop grant or an exact self stop grant cover a self scope whose principal has no identity row, and still withholds a connector stop grant from that scope', async () => {
    const unissued: EmergencyScope = {
      kind: 'self',
      principalKind: 'agent',
      principalId: 'agent-never-issued',
    };
    const unissuedPrincipal: EmergencyPrincipal = {
      principalKind: 'agent',
      principalId: 'agent-never-issued',
    };
    await withDatabase(async (harness) => {
      const { grant } = await acceptEmergencyAuthority(harness, 'idem-global', 'stop', globalScope);
      expect(await authorityOf(harness, human, unissued)).toStrictEqual({
        kind: 'emergency_grant',
        grantId: grant.id,
      });
      const recorded = await stop(harness, {
        actor: human,
        scope: unissued,
        authority: { kind: 'emergency_grant', grantId: grant.id },
        idempotencyKey: 'idem-stop-unissued-global',
      });
      expect(recorded).toStrictEqual({
        id: matching.stringMatching(/^emr_[0-9a-f]{32}$/u),
        sequence: 1,
        event: 'stop',
        scope: unissued,
        scopeKey: 'self:agent:agent-never-issued',
        actor: human,
        authority: { kind: 'emergency_grant', grantId: grant.id },
        idempotency: {
          workspaceId: 'default',
          operationContractDigest: digest,
          idempotencyKey: 'idem-stop-unissued-global',
          intentDigest: intentDigestFor('self:agent:agent-never-issued'),
          callerRequestId: 'caller-idem-stop-unissued-global',
        },
        recordedAt,
      });
      expect(
        await stopFor(harness, { bindingId: 'binding-a', principal: unissuedPrincipal }),
      ).toStrictEqual({ restrictionId: recorded.id, scopeKey: recorded.scopeKey });
    });
    await withDatabase(async (harness) => {
      const { grant } = await acceptEmergencyAuthority(harness, 'idem-self', 'stop', unissued);
      expect(await authorityOf(harness, human, unissued)).toStrictEqual({
        kind: 'emergency_grant',
        grantId: grant.id,
      });
    });
    await withDatabase(async (harness) => {
      await acceptEmergencyAuthority(harness, 'idem-connector', 'stop', connectorA);
      expect(await authorityOf(harness, human, unissued)).toStrictEqual({ kind: 'none' });
    });
  });
});

describe('authority emergency restrictions', () => {
  it('restricts actions on the stopped connector binding and leaves actions on another binding unrestricted', async () => {
    await withDatabase(async (harness) => {
      const { grant } = await acceptEmergencyAuthority(harness, 'idem-global', 'stop', globalScope);
      const restriction = await stop(harness, {
        actor: human,
        scope: connectorA,
        authority: { kind: 'emergency_grant', grantId: grant.id },
        idempotencyKey: 'idem-stop-a',
      });
      expect(restriction).toStrictEqual({
        id: matching.stringMatching(/^emr_[0-9a-f]{32}$/u),
        sequence: 1,
        event: 'stop',
        scope: connectorA,
        scopeKey: 'connector:binding-a',
        actor: human,
        authority: { kind: 'emergency_grant', grantId: grant.id },
        idempotency: {
          workspaceId: 'default',
          operationContractDigest: digest,
          idempotencyKey: 'idem-stop-a',
          intentDigest: intentDigestFor('connector:binding-a'),
          callerRequestId: 'caller-idem-stop-a',
        },
        recordedAt,
      });
      const proposer: EmergencyPrincipal = { principalKind: 'agent', principalId: 'agent-1' };
      expect(await stopFor(harness, { bindingId: 'binding-a', principal: proposer })).toStrictEqual(
        { restrictionId: restriction.id, scopeKey: restriction.scopeKey },
      );
      expect(await stopFor(harness, { bindingId: 'binding-b', principal: proposer })).toStrictEqual(
        null,
      );
      expect(await activeStops(harness)).toStrictEqual({
        restrictions: [listed(restriction)],
        unreadableScopes: [],
      });
    });
  });

  it('applies a derived self-stop only to actions proposed by the stopping principal', async () => {
    await withDatabase(async (harness) => {
      const issued = await issueAgentThroughControlChange(harness);
      const restriction = await stop(harness, {
        actor: issued,
        scope: { kind: 'self', principalKind: 'agent', principalId: issued.principalId },
        authority: { kind: 'derived_self_stop' },
        idempotencyKey: 'idem-self',
      });
      expect(restriction.authority).toStrictEqual({ kind: 'derived_self_stop' });
      expect(await stopFor(harness, { bindingId: 'binding-a', principal: issued })).toStrictEqual({
        restrictionId: restriction.id,
        scopeKey: restriction.scopeKey,
      });
      expect(
        await stopFor(harness, {
          bindingId: 'binding-a',
          principal: { principalKind: 'agent', principalId: 'agent-other' },
        }),
      ).toStrictEqual(null);
    });
  });

  it('treats a scope as restricted only while its latest event by sequence is a stop', async () => {
    await withDatabase(async (harness) => {
      const { grant } = await acceptEmergencyAuthority(harness, 'idem-global', 'stop', globalScope);
      const authority = { kind: 'emergency_grant', grantId: grant.id } as const;
      const first = await stop(harness, {
        actor: human,
        scope: connectorA,
        authority,
        idempotencyKey: 'idem-first',
      });
      await acceptEmergencyAuthority(harness, 'idem-lift', 'resume', connectorA);
      const lifted = await write(harness, (context) =>
        resumeScope(context, {
          access: harness.access,
          principal: human,
          scope: connectorA,
          idempotency: {
            workspaceId: 'default',
            operationContractDigest: digest,
            idempotencyKey: 'idem-resume',
            callerRequestId: 'caller-idem-resume',
          },
          recordedAt,
          appendAudit: harness.append,
        }),
      );
      expect(lifted).toMatchObject({ kind: 'resumed' });
      expect(await activeStops(harness)).toStrictEqual({ restrictions: [], unreadableScopes: [] });
      const again = await stop(harness, {
        actor: human,
        scope: connectorA,
        authority,
        idempotencyKey: 'idem-again',
      });
      expect(first.sequence).toBe(1);
      expect(again.sequence).toBe(3);
      expect(await activeStops(harness)).toStrictEqual({
        restrictions: [listed(again)],
        unreadableScopes: [],
      });
    });
  });

  it('keeps one stop row per key: a repeat under another scope or contract digest fails the unique key and the key still finds the first row', async () => {
    await withDatabase(async (harness) => {
      const { grant } = await acceptEmergencyAuthority(harness, 'idem-global', 'stop', globalScope);
      const authority = { kind: 'emergency_grant', grantId: grant.id } as const;
      const first = await stop(harness, {
        actor: human,
        scope: connectorA,
        authority,
        idempotencyKey: 'idem-stop',
      });
      const lookup = () =>
        read(harness, (context) =>
          lookupStopKey(context, {
            access: harness.access,
            principal: human,
            scope: connectorA,
            workspaceId: 'default',
            idempotencyKey: 'idem-stop',
          }),
        );
      expect(await lookup()).toBe('recorded');
      for (const repeat of [
        { scope: connectorB, operationContractDigest: digest },
        { scope: connectorA, operationContractDigest: otherDigest },
      ]) {
        expect(
          await failureOf(
            stop(harness, { actor: human, authority, idempotencyKey: 'idem-stop', ...repeat }),
          ),
        ).toContain('UNIQUE constraint failed');
      }
      expect(await lookup()).toBe('recorded');
      expect(await harness.query(`SELECT id FROM ${restrictionsTable}`)).toStrictEqual([
        { id: first.id },
      ]);
    });
  });

  it('refuses to record a stop under an authority the actor does not hold and writes no restriction', async () => {
    await withDatabase(async (harness) => {
      const issued = await issueAgentThroughControlChange(harness);
      const { grant: resumeGrant } = await acceptEmergencyAuthority(
        harness,
        'idem-resume',
        'resume',
        globalScope,
      );
      const { grant: stopGrantA } = await acceptEmergencyAuthority(
        harness,
        'idem-stop-a',
        'stop',
        connectorA,
      );
      const attempts = [
        stop(harness, {
          actor: issued,
          scope: { kind: 'workspace', workspaceId: 'default' },
          authority: { kind: 'derived_self_stop' },
          idempotencyKey: 'idem-agent-workspace',
        }),
        stop(harness, {
          actor: human,
          scope: connectorA,
          authority: { kind: 'emergency_grant', grantId: resumeGrant.id },
          idempotencyKey: 'idem-resume-grant',
        }),
        stop(harness, {
          actor: human,
          scope: connectorB,
          authority: { kind: 'emergency_grant', grantId: stopGrantA.id },
          idempotencyKey: 'idem-other-connector',
        }),
        stop(harness, {
          actor: issued,
          scope: connectorA,
          authority: { kind: 'emergency_grant', grantId: stopGrantA.id },
          idempotencyKey: 'idem-agent-grant',
        }),
        stop(harness, {
          actor: human,
          scope: globalScope,
          authority: { kind: 'derived_self_stop' },
          idempotencyKey: 'idem-human-derived',
        }),
      ];
      for (const attempt of attempts) {
        expect(await failureOf(attempt)).toContain('EmergencyStopAuthorityError');
      }
      expect(await harness.query(`SELECT * FROM ${restrictionsTable}`)).toStrictEqual([]);
    });
  });
});
