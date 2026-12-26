import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect, type Scope } from 'effect';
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
  createAuthorityOwner,
  type AuthorityPersistenceAccess,
} from '@stendar/control/authority/assembly';
import {
  CONTROL_CHANGE_PENDING_INDEX_PERSISTENCE_DEFINITION,
  CONTROL_CHANGE_TERMS_DIGEST_PERSISTENCE_DEFINITIONS,
  CONTROL_CHANGE_V2_PERSISTENCE_DEFINITIONS,
  CONTROL_CHANGE_V2_TABLES,
  createControlChangeOwner,
  type ControlChangeActiveGrantReaders,
} from '@stendar/control/authority/control-changes/assembly';
import type { ControlChangeRequestV2 } from '@stendar/control/authority/control-changes';
import {
  CONTROL_CHANGE_DECIDE_OPERATION,
  controlChangeDecisionPrompt,
  decisionChallengeMaterial,
} from '@stendar/control/authority/decisions';
import {
  ControlChangeAcceptanceRejected,
  createDecisionOwner,
  type ControlChangeAcceptanceAppliers,
} from '@stendar/control/authority/decisions/assembly';
import { makeAuthorityOperationComposition } from '@stendar/control/authority/operations';
import {
  activeEmergencyGrantsWithTerms,
  applyAcceptedEmergencyAuthority,
  EMERGENCY_PERSISTENCE_DEFINITIONS,
  EMERGENCY_RESUME_INDEX_PERSISTENCE_DEFINITIONS,
  EMERGENCY_STANDING_PERSISTENCE_DEFINITIONS,
} from '@stendar/control/authority/emergency/assembly';
import { PROPOSAL_ASSIGNMENT_PERSISTENCE_DEFINITIONS } from '@stendar/control/authority/proposals/assembly';
import { ACTIONS_PERSISTENCE_DEFINITIONS } from '@stendar/control/actions/assembly';
import { makeEmergencyStop } from '@stendar/control/coordination/emergency-stop';
import { LIFECYCLE_PERSISTENCE_DEFINITIONS } from '@stendar/control/lifecycle/assembly';
import { canonicalJsonBytes } from '@stendar/control/contracts';
import {
  HumanSessionPrincipalContextSchema,
  NonHumanCredentialPrincipalContextSchema,
  OperationIdSchema,
  OperationReferenceSchema,
  TraceCorrelationSchema,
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
  type TrustedClockResource,
} from '@stendar/control/resources';
import { observeTrustedTime } from '@stendar/control/lifecycle';
import {
  openSqliteTestDatabase,
  type AlterableTestDatabase,
} from './support/sqlite-test-database.js';
import { columnsOf } from './support/stored-columns.js';
import { commitEnrolledPassphrase } from './support/enrolled-passphrase.js';
import { noActiveGrants } from './support/control-change-no-active-grants.js';
import {
  ownerDecidesEveryGrant,
  recordFixtureOwner,
  ownerGrant,
} from './support/owner-decision.js';

const directories: string[] = [];
const secret = 'abcdefghijklmno';
const start = Date.UTC(2026, 9, 8);
const runtime = 'runtime-control-change-v2';
const digest = 'ab'.repeat(32);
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
  readonly resource: AlterableTestDatabase;
  readonly access: AuthorityPersistenceAccess;
  readonly clock: TrustedClockResource;
  readonly sessions: HumanSessionService;
  readonly session: HumanSession;
  readonly privateKey: KeyObject;
  readonly principal: ReturnType<typeof HumanSessionPrincipalContextSchema.parse>;
  readonly append: (
    context: Parameters<typeof appendAuditRecord>[0],
    record: Parameters<typeof appendAuditRecord>[1]['record'],
  ) => void;
  readonly installGlobalRoute: () => Promise<void>;
  readonly execute: (sql: string, parameters?: readonly unknown[]) => Promise<void>;
  readonly attempt: (sql: string, parameters?: readonly unknown[]) => Promise<string | null>;
  readonly query: (
    sql: string,
    parameters?: readonly unknown[],
  ) => Promise<readonly Readonly<Record<string, unknown>>[]>;
}

const withDatabase = async <A>(run: (harness: Harness) => Promise<A>): Promise<A> => {
  const directory = mkdtempSync(join(tmpdir(), 'stendar-control-change-v2-'));
  directories.push(directory);
  const databasePath = join(directory, 'product.sqlite');
  const clock: TrustedClockResource = {
    monotonicEpoch: () => Effect.succeed(monotonicEpoch('control-change-v2-epoch')),
    monotonicNow: () => Effect.succeed(start),
    wallClockNow: () => Effect.succeed(start),
    withCheckpoint(observe) {
      return observe(() => this.readCheckpoint());
    },
    readCheckpoint: () =>
      Effect.succeed({
        wallClockMilliseconds: start,
        monotonicMilliseconds: start,
        monotonicEpoch: monotonicEpoch('control-change-v2-epoch'),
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
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const resource = yield* openSqliteTestDatabase(databasePath, 2_000);
        const access: AuthorityPersistenceAccess = {
          queryRows: (context, sql, parameters) =>
            resource.readTransaction(context).queryRows(sql, parameters),
          execute: (context, sql, parameters) =>
            resource.writeTransaction(context).execute(sql, parameters),
        };
        const execute: Harness['execute'] = (sql, parameters) =>
          Effect.runPromise(
            resource.write((context) =>
              Effect.sync(() => {
                resource.writeTransaction(context).execute(sql, parameters);
              }),
            ),
          );
        const attempt: Harness['attempt'] = async (sql, parameters) => {
          const result = await Effect.runPromise(
            Effect.result(
              resource.write((context) =>
                Effect.sync(() => {
                  resource.writeTransaction(context).execute(sql, parameters);
                }),
              ),
            ),
          );
          return result._tag === 'Success' ? null : failureText(result.failure);
        };
        const applyV2Definitions = async () => {
          for (const definition of [
            ...CONTROL_CHANGE_V2_PERSISTENCE_DEFINITIONS,
            ...CONTROL_CHANGE_TERMS_DIGEST_PERSISTENCE_DEFINITIONS,
            CONTROL_CHANGE_PENDING_INDEX_PERSISTENCE_DEFINITION,
          ]) {
            await execute(definition.createStatement);
          }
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
            ]) {
              resource.writeTransaction(context).execute(definition.createStatement);
            }
            resource
              .writeTransaction(context)
              .execute(
                "INSERT INTO stendar_identity_humans (id, display_name, authority_state, authority_epoch, created_at) VALUES ('human-1', 'Avery', 'active', 1, '2026-10-08T00:00:00.000Z')",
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
            recordFixtureOwner(context, { access, ownerId: humanId('human-1') });
          }),
        );
        yield* Effect.promise(applyV2Definitions);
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
        const query: Harness['query'] = (sql, parameters) =>
          Effect.runPromise(
            resource.read((context) =>
              Effect.sync(() =>
                columnsOf(resource.readTransaction(context).queryRows(sql, parameters)),
              ),
            ),
          );
        return yield* Effect.promise(() =>
          run({
            resource,
            access,
            clock,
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
            installGlobalRoute: () =>
              Effect.runPromise(
                resource.write((context) =>
                  Effect.sync(() => {
                    commitEnrollmentGlobalRoute(context, {
                      access,
                      choice: 'global',
                      humanId: enrolledHuman,
                      attemptId: 'control-change-v2-route',
                    });
                  }),
                ),
              ),
            execute,
            attempt,
            query,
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

const m3Owner = (
  harness: Harness,
  clock: Parameters<typeof createControlChangeOwner>[0]['clock'] = ownerClock,
  activeGrants: ControlChangeActiveGrantReaders = noActiveGrants,
) =>
  createControlChangeOwner({
    activeGrants,
    proposalCompleters: {},
    resource: harness.resource,
    access: harness.access,
    clock,
    runtimeInstanceId: runtime,
    appendAudit: harness.append,
  });

const decisionOwner = (
  harness: Harness,
  options: {
    readonly acceptanceAppliers?: ControlChangeAcceptanceAppliers;
    readonly activeGrants?: ControlChangeActiveGrantReaders;
  } = {},
) =>
  createDecisionOwner({
    activeGrants: noActiveGrants,
    resource: harness.resource,
    sessions: harness.sessions,
    access: harness.access,
    credentials: createCredentialOwner({ access: harness.access, scopes: ['books.read'] }),
    clock: ownerClock,
    runtimeInstanceId: runtime,
    appendAudit: harness.append,
    ...options,
  });

const standingDocument = (principalKind: 'agent' | 'automation', principalId: string) => ({
  subject: { principalKind, principalId },
  workspaceId: 'default',
  effectType: 'exchange_order',
  accounts: { kind: 'any' },
  instruments: { kind: 'list', values: ['BTC-USD', 'ETH-USD'] },
  sides: { kind: 'any' },
  executionPostures: { kind: 'list', values: ['verification_fixture'] },
  executionBindings: { kind: 'any' },
  perActionNotional: { kind: 'bounded', amount: '100' },
  rollingNotional: { kind: 'bounded', amount: '1000', windowMilliseconds: 86_400_000 },
  rollingCount: { kind: 'unbounded' },
  expiry: { kind: 'no_expiry' },
  composition: { kind: 'standalone_only' },
  uncertainty: { kind: 'none' },
});

const policyDocument = {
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

const proposals = {
  issueCredential: {
    kind: 'issue_credential',
    principalKind: 'agent',
    displayName: 'Reader',
    scopes: ['books.read'],
    expiresAt: '2027-01-01T00:00:00.000Z',
  },
  changeCredentialScopes: {
    kind: 'change_credential_scopes',
    credentialId: 'credential-agent-2',
    scopes: ['books.read'],
    expectedCredentialVersion: 1,
  },
  changeRouteManagementGrant: {
    kind: 'change_route_management_grant',
    targetHumanId: 'human-1',
    change: 'revoke',
    expectedGrantVersion: 1,
  },
  standingForAgent: {
    kind: 'create_standing_authorization',
    document: standingDocument('agent', 'agent-1'),
  },
  changePolicy: { kind: 'change_policy', expectedRevision: 1, document: policyDocument },
  emergencyStop: {
    kind: 'grant_emergency_authority',
    capability: 'stop',
    scope: { kind: 'global' },
  },
} as const;

const body = (idempotencyKey: string, proposal: unknown) => ({
  idempotencyKey,
  callerRequestId: `caller-${idempotencyKey}`,
  operationId: 'authority.control-change.create',
  operationContractDigest: digest,
  proposal,
});

const createAccepted = async (
  owner: Pick<ReturnType<typeof m3Owner>, 'create'>,
  principal: unknown,
  requestBody: unknown,
): Promise<ControlChangeRequestV2> => {
  const result = await Effect.runPromise(owner.create({ principal, body: requestBody }));
  if (result.kind !== 'accepted') throw new Error(`expected acceptance ${JSON.stringify(result)}`);
  return result.request;
};

const decide = async (
  harness: Harness,
  decisions: ReturnType<typeof decisionOwner>,
  request: ControlChangeRequestV2,
  requestId: string,
) => {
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
    requestId,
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
  return (owner: ReturnType<typeof decisionOwner>) =>
    Effect.runPromise(
      owner.decide({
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

const observedTime = (
  wallClockMilliseconds: number,
  monotonicProgress: number,
  previousStatus: 'trusted' | 'clock_uncertain' = 'trusted',
) => {
  const epoch = monotonicEpoch('waiting-requests');
  return observeTrustedTime({
    previous: {
      wallClockMilliseconds: start,
      monotonicMilliseconds: 0,
      monotonicEpoch: epoch,
      status: previousStatus,
      lastTrustedWallClockMilliseconds: start,
    },
    monotonicMilliseconds: monotonicProgress,
    monotonicEpoch: epoch,
    wallClockMilliseconds,
  });
};

const tableRows = (harness: Harness, table: string) =>
  harness.query(`SELECT * FROM ${table} ORDER BY rowid`);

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

describe('control-change owner', () => {
  it('looks up pending requests without scanning historical changes in either clock mode', async () => {
    await withDatabase(async (harness) => {
      await harness.installGlobalRoute();
      const owner = m3Owner(harness);
      for (let i = 0; i < 32; i += 1) {
        const request = await createAccepted(
          owner,
          agent,
          body(`history-${i}`, proposals.changePolicy),
        );
        expect((await Effect.runPromise(owner.withdraw(agent, request.id))).kind).toBe(
          'requester_withdrawn',
        );
      }
      await createAccepted(owner, agent, body('waiting', proposals.changePolicy));
      for (const status of ['trusted', 'clock_uncertain'] as const) {
        const plan: string[] = [];
        const access: AuthorityPersistenceAccess = {
          ...harness.access,
          queryRows: (context, sql, parameters) => {
            const steps = columnsOf(
              harness.access.queryRows(context, `EXPLAIN QUERY PLAN ${sql}`, parameters),
            );
            plan.push(...steps.map((step) => String(step.detail)));
            return harness.access.queryRows(context, sql, parameters);
          },
        };
        const reader = m3Owner({ ...harness, access });
        const time = observedTime(start, 0, status);
        expect(await Effect.runPromise(reader.countWaitingForHuman(harness.principal, time))).toBe(
          1,
        );
        expect(plan.length).toBeGreaterThan(0);
        expect(
          plan.filter((step) => step.startsWith('SCAN ')),
          status,
        ).toEqual([]);
      }
    });
  });

  it('counts only my assigned workspace requests without expiring or auditing them during a read', async () => {
    await withDatabase(async (harness) => {
      await harness.installGlobalRoute();
      const request = await createAccepted(
        m3Owner(harness),
        agent,
        body('pending-policy', proposals.changePolicy),
      );
      const before = await databaseRows(harness);
      const atExpiry = Date.parse(request.expiresAt);
      const reader = m3Owner(harness, {
        ...ownerClock,
        wallClockNow: () => Effect.succeed(atExpiry),
      });
      const countAt = (time: ReturnType<typeof observedTime>, principal = harness.principal) =>
        Effect.runPromise(reader.countWaitingForHuman(principal, time));
      const initial = observedTime(start, 0);
      expect(
        await countAt(
          initial,
          HumanSessionPrincipalContextSchema.parse({
            ...harness.principal,
            workspaceId: 'elsewhere',
          }),
        ),
      ).toBe(0);
      expect(
        await countAt(
          initial,
          HumanSessionPrincipalContextSchema.parse({
            ...harness.principal,
            humanId: 'another-human',
          }),
        ),
      ).toBe(0);
      const elapsed = atExpiry - start;
      const jumped = observedTime(atExpiry, 1_000);
      expect(jumped.status).toBe('clock_uncertain');
      expect(await countAt(jumped)).toBe(1);
      expect(await countAt(observedTime(atExpiry - 1, elapsed - 1))).toBe(1);
      expect(await countAt(observedTime(atExpiry, elapsed))).toBe(0);
      expect(await countAt(observedTime(atExpiry, 0, 'clock_uncertain'))).toBe(1);
      expect(await databaseRows(harness)).toStrictEqual(before);
    });
  });

  it('creates a request of each M3 kind in the _v2 tables under the category the kind pairs with', async () => {
    await withDatabase(async (harness) => {
      await harness.installGlobalRoute();
      const owner = m3Owner(harness);
      const standing = await createAccepted(
        owner,
        agent,
        body('idem-standing', proposals.standingForAgent),
      );
      const policy = await createAccepted(
        owner,
        agent,
        body('idem-policy', proposals.changePolicy),
      );
      const emergency = await createAccepted(
        owner,
        harness.principal,
        body('idem-emergency', proposals.emergencyStop),
      );
      expect(
        [standing, policy, emergency].map((request) => [
          request.proposal.kind,
          request.category,
          request.state,
          request.assignment?.assignedHumanId,
        ]),
      ).toStrictEqual([
        ['create_standing_authorization', 'financial_authority', 'pending', 'human-1'],
        ['change_policy', 'policy', 'pending', 'human-1'],
        ['grant_emergency_authority', 'execution_controls', 'pending', 'human-1'],
      ]);
      expect(
        await harness.query(
          `SELECT id, kind, category FROM ${CONTROL_CHANGE_V2_TABLES.requests} ORDER BY rowid`,
        ),
      ).toStrictEqual([
        { id: standing.id, kind: 'create_standing_authorization', category: 'financial_authority' },
        { id: policy.id, kind: 'change_policy', category: 'policy' },
        { id: emergency.id, kind: 'grant_emergency_authority', category: 'execution_controls' },
      ]);
      const read = await Effect.runPromise(owner.read(agent, policy.id));
      expect(read.kind === 'visible' ? read.request.proposal : read.kind).toStrictEqual(
        proposals.changePolicy,
      );
    });
  });

  it('rejects a standing authorization whose document workspace is not the caller workspace', async () => {
    await withDatabase(async (harness) => {
      const owner = m3Owner(harness);
      const foreign = {
        kind: 'create_standing_authorization' as const,
        document: { ...standingDocument('agent', 'agent-1'), workspaceId: 'other' },
      };
      const rejected = await Promise.all(
        [agent, harness.principal].map((principal, index) =>
          Effect.runPromise(
            owner.create({
              principal,
              body: body(`idem-foreign-workspace-${index}`, foreign),
            }),
          ),
        ),
      );

      expect(rejected).toStrictEqual([
        { kind: 'rejected', reason: 'invalid-request' },
        { kind: 'rejected', reason: 'invalid-request' },
      ]);
      expect(await tableRows(harness, CONTROL_CHANGE_V2_TABLES.requests)).toStrictEqual([]);
    });
  });

  it('rejects a non-human emergency authority request and a non-human standing authorization naming another principal as invalid requests', async () => {
    await withDatabase(async (harness) => {
      const owner = m3Owner(harness);
      const rejected = await Promise.all(
        [
          proposals.emergencyStop,
          {
            kind: 'create_standing_authorization',
            document: standingDocument('agent', 'agent-2'),
          },
          {
            kind: 'create_standing_authorization',
            document: standingDocument('automation', 'agent-1'),
          },
        ].map((proposal, index) =>
          Effect.runPromise(
            owner.create({ principal: agent, body: body(`idem-denied-${index}`, proposal) }),
          ),
        ),
      );
      expect(rejected).toStrictEqual([
        { kind: 'rejected', reason: 'invalid-request' },
        { kind: 'rejected', reason: 'invalid-request' },
        { kind: 'rejected', reason: 'invalid-request' },
      ]);
      expect(await tableRows(harness, CONTROL_CHANGE_V2_TABLES.requests)).toStrictEqual([]);
      const forAgent = await createAccepted(
        owner,
        harness.principal,
        body('idem-human-standing', proposals.standingForAgent),
      );
      expect(forAgent.requester).toStrictEqual({ kind: 'human', id: 'human-1' });
    });
  });

  it('rejects a malformed change_policy proposal whose expected revision is not a positive integer', async () => {
    await withDatabase(async (harness) => {
      const owner = m3Owner(harness);
      const results = await Promise.all(
        [0, 1.5].map((expectedRevision, index) =>
          Effect.runPromise(
            owner.create({
              principal: agent,
              body: body(`idem-revision-${index}`, { ...proposals.changePolicy, expectedRevision }),
            }),
          ),
        ),
      );
      expect(results).toStrictEqual([
        { kind: 'rejected', reason: 'invalid-request' },
        { kind: 'rejected', reason: 'invalid-request' },
      ]);
    });
  });

  it('fails to read a stored request whose kind was edited to an unknown kind', async () => {
    await withDatabase(async (harness) => {
      const owner = m3Owner(harness);
      const request = await createAccepted(
        owner,
        agent,
        body('idem-unknown', proposals.changePolicy),
      );
      await harness.execute(
        `UPDATE ${CONTROL_CHANGE_V2_TABLES.requests} SET kind = 'change_venue', proposed_revision_json = json_set(proposed_revision_json, '$.kind', 'change_venue') WHERE id = ?`,
        [request.id],
      );
      await expect(Effect.runPromise(owner.read(agent, request.id))).rejects.toThrow(
        /invalid control-change revision/u,
      );
    });
  });

  it('fails to read a stored request whose proposed revision was re-spelled without changing its value', async () => {
    await withDatabase(async (harness) => {
      const owner = m3Owner(harness);
      const request = await createAccepted(
        owner,
        agent,
        body('idem-respelled', proposals.changePolicy),
      );
      await harness.execute(
        `UPDATE ${CONTROL_CHANGE_V2_TABLES.requests} SET proposed_revision_json = ' ' || proposed_revision_json WHERE id = ?`,
        [request.id],
      );
      await expect(Effect.runPromise(owner.read(agent, request.id))).rejects.toThrow(
        /invalid control-change revision/u,
      );
    });
  });

  it('fails to read a stored request whose category no longer pairs with its kind', async () => {
    await withDatabase(async (harness) => {
      const owner = m3Owner(harness);
      const request = await createAccepted(
        owner,
        agent,
        body('idem-category', proposals.standingForAgent),
      );
      await harness.execute(
        `UPDATE ${CONTROL_CHANGE_V2_TABLES.requests} SET category = 'policy' WHERE id = ?`,
        [request.id],
      );
      await expect(Effect.runPromise(owner.read(agent, request.id))).rejects.toThrow(
        /invalid control-change request/u,
      );
    });
  });
});

describe('control-change decisions', () => {
  it('returns unsupported and changes no row when an accepted request of an M3 kind has no applier', async () => {
    await withDatabase(async (harness) => {
      await harness.installGlobalRoute();
      const request = await createAccepted(
        m3Owner(harness),
        agent,
        body('idem-unsupported', proposals.changePolicy),
      );
      const decisions = decisionOwner(harness);
      const decideWith = await decide(harness, decisions, request, 'unsupported-decision');
      const before = await databaseRows(harness);
      expect(await decideWith(decisions)).toStrictEqual({ kind: 'unsupported' });
      expect(await databaseRows(harness)).toStrictEqual(before);
    });
  });

  it('runs the applier for an accepted M3 kind inside the decision that records acceptance', async () => {
    await withDatabase(async (harness) => {
      await harness.installGlobalRoute();
      const request = await createAccepted(
        m3Owner(harness),
        agent,
        body('idem-applied', proposals.changePolicy),
      );
      const applied: unknown[] = [];
      const decisions = decisionOwner(harness, {
        acceptanceAppliers: {
          change_policy: (context, input) => {
            applied.push({
              requestId: input.request.id,
              state: columnsOf(
                input.access.queryRows(
                  context,
                  `SELECT state FROM ${CONTROL_CHANGE_V2_TABLES.requests} WHERE id = ?`,
                  [input.request.id],
                ),
              ),
              proposal: input.request.proposal,
              humanId: input.humanId,
              recordedAt: input.recordedAt,
            });
          },
        },
      });
      const decided = await (
        await decide(harness, decisions, request, 'applied-decision')
      )(decisions);
      expect(decided.kind === 'decided' ? decided.request.state : decided.kind).toBe('accepted');
      expect(applied).toStrictEqual([
        {
          requestId: request.id,
          state: [{ state: 'accepted' }],
          proposal: proposals.changePolicy,
          humanId: 'human-1',
          recordedAt: '2026-10-08T00:00:00.000Z',
        },
      ]);
      expect(
        await harness.query(
          `SELECT request_id, outcome FROM ${CONTROL_CHANGE_V2_TABLES.decisions}`,
        ),
      ).toStrictEqual([{ request_id: request.id, outcome: 'accepted' }]);
    });
  });

  it('maps an applier rejection to action_stale and leaves the request pending without a decision', async () => {
    await withDatabase(async (harness) => {
      await harness.installGlobalRoute();
      const request = await createAccepted(
        m3Owner(harness),
        agent,
        body('idem-stale', proposals.standingForAgent),
      );
      const decisions = decisionOwner(harness, {
        acceptanceAppliers: {
          create_standing_authorization: () => {
            throw new ControlChangeAcceptanceRejected();
          },
        },
      });
      const decided = await (
        await decide(harness, decisions, request, 'stale-decision')
      )(decisions);
      expect(decided.kind).toBe('action_stale');
      expect(
        await harness.query(`SELECT state FROM ${CONTROL_CHANGE_V2_TABLES.requests}`),
      ).toStrictEqual([{ state: 'pending' }]);
      expect(await tableRows(harness, CONTROL_CHANGE_V2_TABLES.decisions)).toStrictEqual([]);
    });
  });

  it('carries the exact consequence text for every control-change kind in its decision prompt', async () => {
    await withDatabase(async (harness) => {
      await harness.installGlobalRoute();
      const owner = m3Owner(harness);
      const created = [
        await createAccepted(owner, agent, body('idem-prompt-issue', proposals.issueCredential)),
        await createAccepted(
          owner,
          agent,
          body('idem-prompt-scopes', proposals.changeCredentialScopes),
        ),
        await createAccepted(
          owner,
          harness.principal,
          body('idem-prompt-grant', proposals.changeRouteManagementGrant),
        ),
        await createAccepted(
          owner,
          agent,
          body('idem-prompt-standing', proposals.standingForAgent),
        ),
        await createAccepted(owner, agent, body('idem-prompt-policy', proposals.changePolicy)),
        await createAccepted(
          owner,
          harness.principal,
          body('idem-prompt-emergency', proposals.emergencyStop),
        ),
      ];
      expect(
        created.map((request) => {
          const prompt = controlChangeDecisionPrompt(request, '2026-10-08T00:05:00.000Z', null);
          return [prompt.requestKind, prompt.authorityRequested, prompt.consequences];
        }),
      ).toStrictEqual([
        [
          'issue_credential',
          'integration_access',
          'Accepting creates one non-human principal and credential. The secret is available once to this session through the issuance reveal operation. Rejecting records rejection and creates nothing.',
        ],
        [
          'change_credential_scopes',
          'integration_access',
          'Accepting replaces the named credential scopes when the expected credential version matches. Rejecting leaves credentials unchanged.',
        ],
        [
          'change_route_management_grant',
          'financial_authority',
          'Accepting applies the named grant change when the expected grant version matches. Rejecting leaves grants unchanged.',
        ],
        [
          'create_standing_authorization',
          'financial_authority',
          'Accepting creates the standing authorization exactly as shown. It applies only to proposals made after acceptance. Rejecting creates nothing.',
        ],
        [
          'change_policy',
          'policy',
          'Accepting replaces the active policy with the shown revision when the expected revision still matches. Rejecting leaves policy unchanged.',
        ],
        [
          'grant_emergency_authority',
          'execution_controls',
          'Accepting grants the requesting human the shown emergency capability at the shown scope. Rejecting grants nothing.',
        ],
      ]);
    });
  });
});

describe('a permission to stop whose record is damaged', () => {
  const permissionReaders: ControlChangeActiveGrantReaders = {
    ...noActiveGrants,
    grant_emergency_authority: (context, { access, terms, limit }) =>
      activeEmergencyGrantsWithTerms(context, { access, ...terms, limit }),
  };

  const prepareStops = async (harness: Harness) => {
    await harness.installGlobalRoute();
    for (const { createStatement } of [
      ...LIFECYCLE_PERSISTENCE_DEFINITIONS,
      ...ACTIONS_PERSISTENCE_DEFINITIONS,
      ...PROPOSAL_ASSIGNMENT_PERSISTENCE_DEFINITIONS,
      ...EMERGENCY_PERSISTENCE_DEFINITIONS,
      ...EMERGENCY_RESUME_INDEX_PERSISTENCE_DEFINITIONS,
    ]) {
      await harness.execute(createStatement);
    }
    for (const { statements } of EMERGENCY_STANDING_PERSISTENCE_DEFINITIONS) {
      for (const statement of statements) await harness.execute(statement);
    }
  };

  const askAndAccept = async (harness: Harness, key: string) => {
    const request = await createAccepted(
      m3Owner(harness, ownerClock, permissionReaders),
      harness.principal,
      body(key, proposals.emergencyStop),
    );
    const decisions = decisionOwner(harness, {
      activeGrants: permissionReaders,
      acceptanceAppliers: {
        grant_emergency_authority: (context, input) => {
          applyAcceptedEmergencyAuthority(context, { ...input, appendAudit: harness.append });
        },
      },
    });
    const decided = await (await decide(harness, decisions, request, key))(decisions);
    return decided.kind;
  };

  const stopEverything = (harness: Harness, key: string) =>
    Effect.runPromise(
      Effect.scoped(
        Effect.flatMap(Effect.context<Scope.Scope>(), (cancelling) =>
          makeEmergencyStop({
            cancelling,
            resource: harness.resource,
            access: harness.access,
            clock: harness.clock,
          }).emergencyStop({
            principal: harness.principal,
            scope: { kind: 'global' },
            idempotencyKey: key,
            callerRequestId: `caller-${key}`,
            operationContractDigest: digest,
          }),
        ),
      ),
    );

  const permissions = async (harness: Harness) =>
    (await harness.query('SELECT id FROM stendar_authority_emergency_grants ORDER BY rowid')).map(
      ({ id }) => id,
    );

  it.each([
    ['scope', "scope_json = '{}'"],
    ['kind of scope', "scope_kind = 'connector'"],
  ])(
    'allows nothing when its %s cannot be read, and gives way to one that is asked for again',
    async (_what, damage) => {
      await withDatabase(async (harness) => {
        await prepareStops(harness);
        expect(await askAndAccept(harness, 'first-permission')).toBe('decided');
        expect(await askAndAccept(harness, 'same-permission')).toBe('action_stale');
        harness.resource.alter((database) => {
          database.exec(
            `PRAGMA foreign_keys = OFF; PRAGMA ignore_check_constraints = ON; UPDATE stendar_authority_emergency_grants SET ${damage}; PRAGMA ignore_check_constraints = OFF; PRAGMA foreign_keys = ON`,
          );
        });
        expect(await stopEverything(harness, 'damaged-only')).toEqual({ kind: 'forbidden' });

        expect(await askAndAccept(harness, 'second-permission')).toBe('decided');
        expect(await stopEverything(harness, 'permitted')).toMatchObject({ kind: 'stopped' });

        const [, second] = await permissions(harness);
        expect(
          await harness.query(
            'SELECT emergency_grant_id FROM stendar_authority_emergency_restrictions',
          ),
        ).toEqual([{ emergency_grant_id: second }]);

        await harness.execute(
          "UPDATE stendar_authority_emergency_grants SET status = 'revoked' WHERE id = ?",
          [second],
        );
        expect(await stopEverything(harness, 'damaged-again')).toEqual({ kind: 'forbidden' });
      });
    },
  );

  it.each([
    ['request', "accepted_request_id = 'none'"],
    ['time', "recorded_at = ''"],
  ])('still allows the stop when only its %s cannot be read', async (_what, damage) => {
    await withDatabase(async (harness) => {
      await prepareStops(harness);
      expect(await askAndAccept(harness, 'first-permission')).toBe('decided');
      harness.resource.alter((database) => {
        database.exec(
          `PRAGMA foreign_keys = OFF; PRAGMA ignore_check_constraints = ON; UPDATE stendar_authority_emergency_grants SET ${damage}; PRAGMA ignore_check_constraints = OFF; PRAGMA foreign_keys = ON`,
        );
      });

      expect(await stopEverything(harness, 'permitted')).toMatchObject({ kind: 'stopped' });
      expect(await askAndAccept(harness, 'same-permission')).toBe('action_stale');
    });
  });
});

describe('authority.control-change.create contract', () => {
  const composition = (harness: Harness, acceptanceAppliers?: ControlChangeAcceptanceAppliers) =>
    makeAuthorityOperationComposition({
      grantAuthorization: ownerDecidesEveryGrant,
      controlChanges: m3Owner(harness),
      decisions: decisionOwner(
        harness,
        acceptanceAppliers === undefined ? {} : { acceptanceAppliers },
      ),
      authority: createAuthorityOwner({ resource: harness.resource, access: harness.access }),
      sessions: harness.sessions,
      access: harness.access,
      appendRouteAudit: harness.append,
      now: () => start,
      monotonicNow: () => start,
      readClock: () => 'trusted',
      appendIssuanceAudit: () => Promise.resolve(),
    });

  const createOperation = OperationIdSchema.parse('authority.control-change.create');

  const dispatchCreate = (
    target: ReturnType<typeof composition>,
    idempotencyKey: string,
    proposal: unknown,
  ) => {
    const published = target.registry.describe(createOperation);
    if (published === undefined) throw new Error('missing create operation');
    return Effect.runPromise(
      target.dispatcher.dispatch({
        principal: agent,
        operation: OperationReferenceSchema.parse({
          revision: 'operation-reference.v1',
          kind: 'operation-reference',
          operationId: published.operationId,
          contractVersion: published.contractVersion,
          inputDigest: published.inputDigest,
          outputDigest: published.outputDigest,
          contractDigest: published.contractDigest,
        }),
        input: { idempotencyKey, callerRequestId: `caller-${idempotencyKey}`, proposal },
        trace: TraceCorrelationSchema.parse({
          revision: 'trace-correlation.v1',
          kind: 'trace-correlation',
          traceId: `trace-${idempotencyKey}`,
          requestId: `request-${idempotencyKey}`,
        }),
      }),
    );
  };

  it('accepts a change_policy proposal through the create contract and stores it in the _v2 requests table', async () => {
    await withDatabase(async (harness) => {
      await harness.installGlobalRoute();
      const m3 = await dispatchCreate(
        composition(harness),
        'idem-dispatch-m3',
        proposals.changePolicy,
      );
      expect(m3).toMatchObject({
        kind: 'normalized-result',
        output: {
          kind: 'accepted',
          request: { category: 'policy', proposal: proposals.changePolicy, state: 'pending' },
        },
      });
      expect(
        await harness.query(`SELECT kind, category FROM ${CONTROL_CHANGE_V2_TABLES.requests}`),
      ).toStrictEqual([{ kind: 'change_policy', category: 'policy' }]);
    });
  });

  const dispatch = (
    target: ReturnType<typeof composition>,
    operationId: string,
    principal: Parameters<ReturnType<typeof composition>['dispatcher']['dispatch']>[0]['principal'],
    input: unknown,
    traceId: string,
  ) => {
    const published = target.registry.describe(OperationIdSchema.parse(operationId));
    if (published === undefined) throw new Error(`missing ${operationId}`);
    return Effect.runPromise(
      target.dispatcher.dispatch({
        principal,
        operation: OperationReferenceSchema.parse({
          revision: 'operation-reference.v1',
          kind: 'operation-reference',
          operationId: published.operationId,
          contractVersion: published.contractVersion,
          inputDigest: published.inputDigest,
          outputDigest: published.outputDigest,
          contractDigest: published.contractDigest,
        }),
        input,
        trace: TraceCorrelationSchema.parse({
          revision: 'trace-correlation.v1',
          kind: 'trace-correlation',
          traceId,
          requestId: traceId,
        }),
      }),
    );
  };

  describe('stored change_policy request', () => {
    it('publishes the request through the m3 read, list, retry, withdraw, begin, and accept contracts and accepts it through its applier', async () => {
      await withDatabase(async (harness) => {
        await harness.installGlobalRoute();
        const applied: string[] = [];
        const target = composition(harness, {
          change_policy: (_context, input) => {
            applied.push(input.request.id);
          },
        });
        const owner = m3Owner(harness);
        const policy = await createAccepted(
          owner,
          agent,
          body('idem-operation-policy', proposals.changePolicy),
        );
        const withdrawable = await createAccepted(
          owner,
          agent,
          body('idem-operation-withdrawable', { ...proposals.changePolicy, expectedRevision: 2 }),
        );
        if (policy.assignment === null) throw new Error('expected an assignment');
        const consequences =
          'Accepting replaces the active policy with the shown revision when the expected revision still matches. Rejecting leaves policy unchanged.';
        const readByAgent = await dispatch(
          target,
          'authority.control-change.read',
          agent,
          { requestId: policy.id },
          'trace-read-agent',
        );
        expect(readByAgent).toMatchObject({
          kind: 'normalized-result',
          output: {
            kind: 'visible',
            request: {
              id: policy.id,
              state: 'pending',
              category: 'policy',
              proposal: proposals.changePolicy,
            },
            prompt: null,
          },
        });
        const readByAssignee = await dispatch(
          target,
          'authority.control-change.read',
          harness.principal,
          { requestId: policy.id },
          'trace-read-assignee',
        );
        expect(readByAssignee).toMatchObject({
          kind: 'normalized-result',
          output: {
            kind: 'visible',
            prompt: {
              requestKind: 'change_policy',
              authorityRequested: 'policy',
              consequences,
              material: proposals.changePolicy,
            },
          },
        });
        const listed = await dispatch(
          target,
          'authority.control-change.list',
          agent,
          {},
          'trace-list-agent',
        );
        expect(listed).toMatchObject({
          kind: 'normalized-result',
          output: {
            kind: 'listed',
            requests: [
              { id: policy.id, proposal: proposals.changePolicy },
              { id: withdrawable.id, proposal: { kind: 'change_policy', expectedRevision: 2 } },
            ],
            nextCursor: null,
          },
        });
        const retried = await dispatch(
          target,
          'authority.routing.retry',
          harness.principal,
          {
            requestId: policy.id,
            expectedRecordVersion: policy.recordVersion,
            expectedRevisionDigest: policy.revisionDigest,
          },
          'trace-retry-policy',
        );
        expect(retried).toMatchObject({
          kind: 'normalized-result',
          output: { kind: 'assignment-exists', request: { id: policy.id, category: 'policy' } },
        });
        const withdrawn = await dispatch(
          target,
          'authority.control-change.withdraw',
          agent,
          { requestId: withdrawable.id },
          'trace-withdraw-policy',
        );
        expect(withdrawn).toMatchObject({
          kind: 'normalized-result',
          output: {
            kind: 'requester_withdrawn',
            request: { id: withdrawable.id, state: 'requester_withdrawn', category: 'policy' },
          },
        });
        const material = decisionChallengeMaterial(policy);
        const payload = canonicalJsonBytes({
          materialVersions: material,
          operation: CONTROL_CHANGE_DECIDE_OPERATION,
        });
        const proofFields = {
          runtimeInstanceId: harness.session.runtimeInstanceId,
          sessionId: harness.session.sessionId,
          use: { kind: 'method' as const, methodId: CHALLENGE_BEGIN_METHOD },
          payloadDigest: createHash('sha256').update(payload).digest('hex'),
          requestId: 'policy-operation-begin',
          clientTimestamp: '2026-10-08T00:00:00.000Z',
        };
        const begun = await dispatch(
          target,
          'authority.decision.begin',
          harness.principal,
          {
            requestId: policy.id,
            sessionId: harness.session.sessionId,
            proof: {
              ...proofFields,
              signature: Buffer.from(
                signBytes(sessionProofSigningBytes(proofFields), harness.privateKey),
              ).toString('base64url'),
            },
          },
          'trace-begin-policy',
        );
        expect(begun).toMatchObject({
          kind: 'normalized-result',
          output: {
            kind: 'begun',
            prompt: {
              requestId: policy.id,
              requestKind: 'change_policy',
              authorityRequested: 'policy',
              consequences,
              material: proposals.changePolicy,
            },
          },
        });
        const challenge =
          begun.kind === 'normalized-result' &&
          typeof begun.output === 'object' &&
          begun.output !== null &&
          'challengeId' in begun.output &&
          'challenge' in begun.output &&
          typeof begun.output.challengeId === 'string' &&
          typeof begun.output.challenge === 'string'
            ? { challengeId: begun.output.challengeId, challenge: begun.output.challenge }
            : undefined;
        if (challenge === undefined)
          throw new Error(`expected a challenge ${JSON.stringify(begun)}`);
        const signature = signBytes(
          decisionChallengeSigningBytes({
            challengeId: challenge.challengeId,
            challenge: new Uint8Array(Buffer.from(challenge.challenge, 'hex')),
            operation: CONTROL_CHANGE_DECIDE_OPERATION,
            materialVersions: material,
            humanId: harness.session.humanId,
            admissionEpoch: harness.session.admissionEpoch,
            runtimeInstanceId: harness.session.runtimeInstanceId,
          }),
          harness.privateKey,
        );
        const decided = await dispatch(
          target,
          'authority.decision.accept',
          harness.principal,
          {
            requestId: policy.id,
            expectedRecordVersion: policy.recordVersion,
            expectedRevisionDigest: policy.revisionDigest,
            expectedAssignmentVersion: policy.assignment.version,
            sessionId: harness.session.sessionId,
            challengeId: challenge.challengeId,
            challenge: challenge.challenge,
            signature: Buffer.from(signature).toString('base64url'),
          },
          'trace-decide-policy',
        );
        expect(decided).toMatchObject({
          kind: 'normalized-result',
          output: {
            kind: 'decided',
            outcome: 'accepted',
            credentialId: null,
            request: {
              id: policy.id,
              state: 'accepted',
              category: 'policy',
              proposal: proposals.changePolicy,
            },
          },
        });
        expect(applied).toStrictEqual([policy.id]);
      });
    });
  });

  const begunDecision = async (input: {
    readonly target: ReturnType<typeof composition>;
    readonly harness: Harness;
    readonly request: ControlChangeRequestV2;
    readonly decodeChallenge: (challenge: string) => Uint8Array;
  }) => {
    const { target, harness, request } = input;
    if (request.assignment === null) throw new Error('expected an assignment');
    const material = decisionChallengeMaterial(request);
    const payload = canonicalJsonBytes({
      materialVersions: material,
      operation: CONTROL_CHANGE_DECIDE_OPERATION,
    });
    const proofFields = {
      runtimeInstanceId: harness.session.runtimeInstanceId,
      sessionId: harness.session.sessionId,
      use: { kind: 'method' as const, methodId: CHALLENGE_BEGIN_METHOD },
      payloadDigest: createHash('sha256').update(payload).digest('hex'),
      requestId: `begin-${request.id}`,
      clientTimestamp: '2026-10-08T00:00:00.000Z',
    };
    const begun = await dispatch(
      target,
      'authority.decision.begin',
      harness.principal,
      {
        requestId: request.id,
        sessionId: harness.session.sessionId,
        proof: {
          ...proofFields,
          signature: Buffer.from(
            signBytes(sessionProofSigningBytes(proofFields), harness.privateKey),
          ).toString('base64url'),
        },
      },
      `trace-begin-${request.id}`,
    );
    if (
      begun.kind !== 'normalized-result' ||
      typeof begun.output !== 'object' ||
      begun.output === null ||
      !('challengeId' in begun.output) ||
      !('challenge' in begun.output) ||
      typeof begun.output.challengeId !== 'string' ||
      typeof begun.output.challenge !== 'string'
    ) {
      throw new Error(`expected a challenge ${JSON.stringify(begun)}`);
    }
    const { challengeId, challenge } = begun.output;
    const signature = signBytes(
      decisionChallengeSigningBytes({
        challengeId,
        challenge: input.decodeChallenge(challenge),
        operation: CONTROL_CHANGE_DECIDE_OPERATION,
        materialVersions: material,
        humanId: harness.session.humanId,
        admissionEpoch: harness.session.admissionEpoch,
        runtimeInstanceId: harness.session.runtimeInstanceId,
      }),
      harness.privateKey,
    );
    return {
      challenge,
      decideInput: {
        requestId: request.id,
        expectedRecordVersion: request.recordVersion,
        expectedRevisionDigest: request.revisionDigest,
        expectedAssignmentVersion: request.assignment.version,
        sessionId: harness.session.sessionId,
        challengeId,
        challenge,
        signature: Buffer.from(signature).toString('base64url'),
      },
    };
  };

  it('issues the m3 decision challenge as 64 lowercase hex characters, refuses any other spelling at decide, and accepts the request with it', async () => {
    await withDatabase(async (harness) => {
      await harness.installGlobalRoute();
      const target = composition(harness, { change_policy: () => undefined });
      const policy = await createAccepted(
        m3Owner(harness),
        agent,
        body('idem-hex-challenge', proposals.changePolicy),
      );
      const { challenge, decideInput } = await begunDecision({
        target,
        harness,
        request: policy,
        decodeChallenge: (encoded) => new Uint8Array(Buffer.from(encoded, 'hex')),
      });

      expect(challenge).toMatch(/^[0-9a-f]{64}$/u);
      const misspelled = [
        Buffer.from(challenge, 'hex').toString('base64url'),
        challenge.toUpperCase(),
        challenge.slice(1),
        `${challenge}0`,
        `g${challenge.slice(1)}`,
      ];
      for (const [index, spelling] of misspelled.entries()) {
        expect(
          await dispatch(
            target,
            'authority.decision.accept',
            harness.principal,
            { ...decideInput, challenge: spelling },
            `trace-misspelled-${index}`,
          ),
        ).toMatchObject({ kind: 'invocation-rejected', code: 'INPUT_INVALID' });
      }
      expect(
        await dispatch(
          target,
          'authority.decision.accept',
          harness.principal,
          decideInput,
          'trace-hex-decide',
        ),
      ).toMatchObject({
        kind: 'normalized-result',
        output: { kind: 'decided', outcome: 'accepted', request: { id: policy.id } },
      });
    });
  });
});
