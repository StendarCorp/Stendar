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
import type { ControlChangeRequestV2 } from '@stendar/control/authority/control-changes';
import {
  CONTROL_CHANGE_DECIDE_OPERATION,
  decisionChallengeMaterial,
} from '@stendar/control/authority/decisions';
import { createDecisionOwner } from '@stendar/control/authority/decisions/assembly';
import {
  POLICY_PERSISTENCE_DEFINITIONS,
  readActivePolicy,
  readPolicyRevision,
} from '@stendar/control/authority/policy/assembly';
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
  CREDENTIAL_REPLACEMENT_PERSISTENCE_DEFINITION,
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
  type TrustedClockResource,
} from '@stendar/control/resources';
import {
  initializeFreshSqliteProductDatabase,
  openSqliteProductDatabase,
} from '../../src/adapters/sqlite-product-database.js';
import { m3AcceptanceAppliers } from '../../src/exchange-lifecycle/assembly.js';
import { commitEnrolledPassphrase } from '../../../../control/tests/support/enrolled-passphrase.js';
import { noActiveGrants } from '../../../../control/tests/support/control-change-no-active-grants.js';
import { columnsOf } from '../../../../control/tests/support/stored-columns.js';

const directories: string[] = [];
const secret = 'abcdefghijklmno';
const start = Date.UTC(2026, 9, 8);
const runtime = 'runtime-authority-policy';
const digest = 'ab'.repeat(32);
const enrolledHuman = humanId('human-1');
const revisionsTable = 'stendar_authority_policy_revisions';
const activeTable = 'stendar_authority_active_policy';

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

const smallOrdersDocument = {
  defaultDecision: 'approval_required',
  rules: [
    {
      kind: 'effect_rule',
      name: 'allow-small-orders',
      match: {
        effectTypes: { kind: 'list', values: ['exchange_order'] },
        accounts: { kind: 'any' },
        instruments: { kind: 'any' },
        sides: { kind: 'any' },
        executionPostures: { kind: 'any' },
      },
      result: 'allow',
      perActionLimit: { maximumWorstCaseNotional: '50', onExceed: 'approval_required' },
    },
  ],
};

const denyAllDocument = { defaultDecision: 'deny', rules: [] };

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
    parts.push(current.message);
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
  readonly execute: (sql: string) => Promise<void>;
  readonly query: (
    sql: string,
    parameters?: readonly unknown[],
  ) => Promise<readonly Readonly<Record<string, unknown>>[]>;
}

const withDatabase = async <A>(run: (harness: Harness) => Promise<A>): Promise<A> => {
  const directory = mkdtempSync(join(tmpdir(), 'stendar-authority-policy-'));
  directories.push(directory);
  const databasePath = join(directory, 'product.sqlite');
  const clock: TrustedClockResource = {
    monotonicEpoch: () => Effect.succeed(monotonicEpoch('authority-policy-epoch')),
    monotonicNow: () => Effect.succeed(start),
    wallClockNow: () => Effect.succeed(start),
    withCheckpoint(observe) {
      return observe(() => this.readCheckpoint());
    },
    readCheckpoint: () =>
      Effect.succeed({
        wallClockMilliseconds: start,
        monotonicMilliseconds: start,
        monotonicEpoch: monotonicEpoch('authority-policy-epoch'),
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
              CREDENTIAL_REPLACEMENT_PERSISTENCE_DEFINITION,
              ...AUDIT_PERSISTENCE_DEFINITIONS,
              ...CONTROL_CHANGE_V2_PERSISTENCE_DEFINITIONS,
              ...CONTROL_CHANGE_TERMS_DIGEST_PERSISTENCE_DEFINITIONS,
              ...POLICY_PERSISTENCE_DEFINITIONS,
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
              attemptId: 'authority-policy-route',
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
            execute: (sql) =>
              Effect.runPromise(
                resource.write((context) =>
                  Effect.sync(() => {
                    resource.writeTransaction(context).execute(sql);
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

const requestPolicyChange = async (
  harness: Harness,
  idempotencyKey: string,
  proposal: { readonly expectedRevision: number; readonly document: unknown },
  principal = agent,
): Promise<ControlChangeRequestV2> => {
  const owner = createControlChangeOwner({
    activeGrants: noActiveGrants,
    proposalCompleters: {},
    resource: harness.resource,
    access: harness.access,
    clock: ownerClock,
    runtimeInstanceId: runtime,
    appendAudit: harness.append,
  });
  const result = await Effect.runPromise(
    owner.create({
      principal,
      body: {
        idempotencyKey,
        callerRequestId: `caller-${idempotencyKey}`,
        operationId: 'authority.control-change.create',
        operationContractDigest: digest,
        proposal: { kind: 'change_policy', ...proposal },
      },
    }),
  );
  if (result.kind !== 'accepted') throw new Error(`expected acceptance ${JSON.stringify(result)}`);
  return result.request;
};

const acceptWithPolicyApplier = async (harness: Harness, request: ControlChangeRequestV2) => {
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

const accept = async (harness: Harness, request: ControlChangeRequestV2) =>
  (await acceptWithPolicyApplier(harness, request))();

const activePolicy = (harness: Harness) =>
  Effect.runPromise(
    harness.resource.read((context) =>
      Effect.sync(() => readActivePolicy(context, { access: harness.access })),
    ),
  );

const policyRevision = (harness: Harness, revision: number) =>
  Effect.runPromise(
    harness.resource.read((context) =>
      Effect.sync(() => readPolicyRevision(context, { access: harness.access, revision })),
    ),
  );

const failureOf = (attempt: Promise<unknown>): Promise<string> =>
  attempt.then(
    (value) => `unexpected success ${JSON.stringify(value)}`,
    (failure: unknown) => failureText(failure),
  );

const requestState = async (harness: Harness, requestId: string) =>
  (
    await harness.query(`SELECT state FROM ${CONTROL_CHANGE_V2_TABLES.requests} WHERE id = ?`, [
      requestId,
    ])
  )[0]?.state;

const decisionAuditRecords = (harness: Harness, requestId: string) =>
  harness.query(
    "SELECT event_type FROM stendar_audit_records WHERE scope = 'authority' AND event_type = 'authority.control-change.decide' AND json_extract(evidence_json, '$.requestId') = ?",
    [requestId],
  );

const databaseRows = async (harness: Harness) => {
  const tables = await harness.query(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
  );
  return Promise.all(
    tables.map(async (table) => ({
      table: table.name,
      rows: await harness.query(`SELECT * FROM ${String(table.name)}`),
    })),
  );
};

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('authority policy revisions', () => {
  it('reads the built-in revision 1 with approval_required and no rules as the active policy of a fresh database without storing a revision', async () => {
    await withDatabase(async (harness) => {
      expect(await activePolicy(harness)).toStrictEqual({
        revision: 1,
        document: { defaultDecision: 'approval_required', rules: [] },
      });
      expect(await harness.query(`SELECT * FROM ${revisionsTable}`)).toStrictEqual([]);
      expect(await harness.query(`SELECT * FROM ${activeTable}`)).toStrictEqual([]);
    });
  });

  it('stores an accepted change_policy document as active revision 2 in the transaction that records the decision and its audit record', async () => {
    await withDatabase(async (harness) => {
      const request = await requestPolicyChange(harness, 'idem-first', {
        expectedRevision: 1,
        document: smallOrdersDocument,
      });
      const decided = await accept(harness, request);
      expect(decided.kind === 'decided' ? decided.request.state : decided.kind).toBe('accepted');
      expect(await activePolicy(harness)).toStrictEqual({
        revision: 2,
        document: smallOrdersDocument,
      });
      expect(
        await harness.query(
          `SELECT revision, accepted_request_id, accepted_by_human_id, recorded_at FROM ${revisionsTable}`,
        ),
      ).toStrictEqual([
        {
          revision: 2,
          accepted_request_id: request.id,
          accepted_by_human_id: 'human-1',
          recorded_at: '2026-10-08T00:00:00.000Z',
        },
      ]);
      expect(await harness.query(`SELECT singleton, revision FROM ${activeTable}`)).toStrictEqual([
        { singleton: 1, revision: 2 },
      ]);
      expect(
        await harness.query(
          `SELECT request_id, outcome FROM ${CONTROL_CHANGE_V2_TABLES.decisions}`,
        ),
      ).toStrictEqual([{ request_id: request.id, outcome: 'accepted' }]);
      expect(await decisionAuditRecords(harness, request.id)).toStrictEqual([
        { event_type: 'authority.control-change.decide' },
      ]);
    });
  });

  it('audits an accepted revision in the default workspace even when the request comes from another workspace', async () => {
    await withDatabase(async (harness) => {
      const request = await requestPolicyChange(
        harness,
        'idem-beta',
        { expectedRevision: 1, document: smallOrdersDocument },
        NonHumanCredentialPrincipalContextSchema.parse({ ...agent, workspaceId: 'workspace-beta' }),
      );
      expect(request.workspaceId).toBe('workspace-beta');

      expect((await accept(harness, request)).kind).toBe('decided');

      const [stored] = await harness.query(`SELECT document_digest FROM ${revisionsTable}`);
      expect(
        (
          await harness.query(
            "SELECT scope, actor_id, evidence_json FROM stendar_audit_records WHERE event_type = 'authority.policy-revision.create'",
          )
        ).map(
          (row): Record<string, unknown> => ({
            ...row,
            evidence_json: JSON.parse(String(row.evidence_json)),
          }),
        ),
      ).toStrictEqual([
        {
          scope: 'default',
          actor_id: 'human-1',
          evidence_json: {
            requestId: request.id,
            revision: 2,
            documentDigest: stored?.document_digest,
            stendarAttribution: { actorId: 'human-1', subjectCredentialIds: [] },
          },
        },
      ]);
    });
  });

  it('fails the decision and leaves every row unchanged when the revision audit append fails', async () => {
    await withDatabase(async (harness) => {
      const request = await requestPolicyChange(harness, 'idem-audit-fault', {
        expectedRevision: 1,
        document: smallOrdersDocument,
      });
      await harness.execute(
        "CREATE TRIGGER policy_revision_audit_fault BEFORE INSERT ON stendar_audit_records WHEN NEW.event_type = 'authority.policy-revision.create' BEGIN SELECT RAISE(ABORT, 'injected audit fault'); END",
      );
      const decide = await acceptWithPolicyApplier(harness, request);
      const before = await databaseRows(harness);
      expect(await failureOf(decide())).toContain('injected audit fault');
      expect(await activePolicy(harness)).toStrictEqual({
        revision: 1,
        document: { defaultDecision: 'approval_required', rules: [] },
      });
      expect(await requestState(harness, request.id)).toBe('pending');
      expect(await databaseRows(harness)).toStrictEqual(before);
    });
  });

  it('returns action_stale for an accepted change whose expected revision differs from the active revision and keeps the active revision', async () => {
    await withDatabase(async (harness) => {
      const first = await requestPolicyChange(harness, 'idem-first', {
        expectedRevision: 1,
        document: smallOrdersDocument,
      });
      const behind = await requestPolicyChange(harness, 'idem-behind', {
        expectedRevision: 1,
        document: denyAllDocument,
      });
      const ahead = await requestPolicyChange(harness, 'idem-ahead', {
        expectedRevision: 3,
        document: denyAllDocument,
      });
      expect((await accept(harness, first)).kind).toBe('decided');
      expect((await accept(harness, behind)).kind).toBe('action_stale');
      expect((await accept(harness, ahead)).kind).toBe('action_stale');
      expect(await activePolicy(harness)).toStrictEqual({
        revision: 2,
        document: smallOrdersDocument,
      });
      expect(await harness.query(`SELECT revision FROM ${revisionsTable}`)).toStrictEqual([
        { revision: 2 },
      ]);
      expect(await requestState(harness, behind.id)).toBe('pending');
      expect(await requestState(harness, ahead.id)).toBe('pending');
      expect(
        await harness.query(`SELECT request_id FROM ${CONTROL_CHANGE_V2_TABLES.decisions}`),
      ).toStrictEqual([{ request_id: first.id }]);
    });
  });

  it('reads the built-in document for revision 1, the stored document for revision 2, and nothing for a revision that was never stored', async () => {
    await withDatabase(async (harness) => {
      const request = await requestPolicyChange(harness, 'idem-first', {
        expectedRevision: 1,
        document: smallOrdersDocument,
      });
      expect((await accept(harness, request)).kind).toBe('decided');
      expect(await policyRevision(harness, 1)).toStrictEqual({
        defaultDecision: 'approval_required',
        rules: [],
      });
      expect(await policyRevision(harness, 2)).toStrictEqual(smallOrdersDocument);
      expect(await policyRevision(harness, 3)).toBeNull();
      expect(await policyRevision(harness, 0)).toBeNull();
    });
  });

  it('fails the decision and leaves no revision, decision, or decision audit record when a storage fault aborts the revision insert', async () => {
    await withDatabase(async (harness) => {
      const request = await requestPolicyChange(harness, 'idem-fault', {
        expectedRevision: 1,
        document: smallOrdersDocument,
      });
      await harness.execute(
        `CREATE TRIGGER policy_revision_insert_fault BEFORE INSERT ON ${revisionsTable} BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END`,
      );
      const decide = await acceptWithPolicyApplier(harness, request);
      const before = await databaseRows(harness);
      expect(await failureOf(decide())).toContain('injected storage fault');
      expect(await harness.query(`SELECT * FROM ${revisionsTable}`)).toStrictEqual([]);
      expect(await harness.query(`SELECT * FROM ${activeTable}`)).toStrictEqual([]);
      expect(
        await harness.query(
          `SELECT request_id FROM ${CONTROL_CHANGE_V2_TABLES.decisions} WHERE request_id = ?`,
          [request.id],
        ),
      ).toStrictEqual([]);
      expect(await decisionAuditRecords(harness, request.id)).toStrictEqual([]);
      expect(await requestState(harness, request.id)).toBe('pending');
      expect(await databaseRows(harness)).toStrictEqual(before);
    });
  });

  it('refuses to read a stored revision whose document no longer matches its recorded digest', async () => {
    await withDatabase(async (harness) => {
      const request = await requestPolicyChange(harness, 'idem-first', {
        expectedRevision: 1,
        document: smallOrdersDocument,
      });
      expect((await accept(harness, request)).kind).toBe('decided');
      await harness.execute(
        `UPDATE ${revisionsTable} SET document_json = '{"defaultDecision":"allow","rules":[]}'`,
      );
      expect(await failureOf(activePolicy(harness))).toContain('invalid stored policy revision');
      expect(await failureOf(policyRevision(harness, 2))).toContain(
        'invalid stored policy revision',
      );
    });
  });

  it('refuses to read a stored revision whose document text was re-spelled without changing its value', async () => {
    await withDatabase(async (harness) => {
      const request = await requestPolicyChange(harness, 'idem-first', {
        expectedRevision: 1,
        document: smallOrdersDocument,
      });
      expect((await accept(harness, request)).kind).toBe('decided');
      await harness.execute(`UPDATE ${revisionsTable} SET document_json = document_json || ' '`);
      expect(await failureOf(activePolicy(harness))).toContain('invalid stored policy revision');
      expect(await failureOf(policyRevision(harness, 2))).toContain(
        'invalid stored policy revision',
      );
    });
  });
});
