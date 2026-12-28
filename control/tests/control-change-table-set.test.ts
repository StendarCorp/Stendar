import { ownerGrant, recordFixtureOwnerOn } from './support/owner-decision.js';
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
import type {
  ControlChangeProposalV2,
  ControlChangeRequest,
} from '@stendar/control/authority/control-changes';
import {
  CONTROL_CHANGE_DECIDE_OPERATION,
  decisionChallengeMaterial,
} from '@stendar/control/authority/decisions';
import { createDecisionOwner } from '@stendar/control/authority/decisions/assembly';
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
} from '@stendar/control/identity/sessions/assembly';
import { acquireAuthenticationAdmissionController } from '@stendar/control/identity/throttle/assembly';
import {
  monotonicEpoch,
  type PassphraseDerivationResource,
  type TrustedClockResource,
} from '@stendar/control/resources';
import { openSqliteTestDatabase } from './support/sqlite-test-database.js';
import { commitEnrolledPassphrase } from './support/enrolled-passphrase.js';
import { noActiveGrants } from './support/control-change-no-active-grants.js';
import { columnsOf } from './support/stored-columns.js';

const directories: string[] = [];
const secret = 'abcdefghijklmno';
const start = Date.UTC(2026, 8, 23);
const runtime = 'runtime-table-set';
const digest = 'cd'.repeat(32);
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

interface Harness {
  readonly owner: ReturnType<typeof createControlChangeOwner>;
  readonly decisions: ReturnType<typeof createDecisionOwner>;
  readonly session: HumanSession;
  readonly privateKey: KeyObject;
  readonly principal: ReturnType<typeof HumanSessionPrincipalContextSchema.parse>;
  readonly installGlobalRoute: () => Promise<void>;
  readonly query: (
    sql: string,
    parameters?: readonly unknown[],
  ) => Promise<readonly Readonly<Record<string, unknown>>[]>;
}

const withV2Tables = async <A>(run: (harness: Harness) => Promise<A>): Promise<A> => {
  const directory = mkdtempSync(join(tmpdir(), 'stendar-table-set-'));
  directories.push(directory);
  const databasePath = join(directory, 'product.sqlite');
  const clock = {
    monotonicEpoch: () => Effect.succeed(monotonicEpoch('table-set-epoch')),
    monotonicNow: () => Effect.succeed(start),
    wallClockNow: () => Effect.succeed(start),
    withCheckpoint(observe) {
      return observe(() => this.readCheckpoint());
    },
    readCheckpoint: () =>
      Effect.succeed({
        wallClockMilliseconds: start,
        monotonicMilliseconds: start,
        monotonicEpoch: monotonicEpoch('table-set-epoch'),
        status: 'trusted',
        lastTrustedWallClockMilliseconds: start,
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
        const access: AuthorityPersistenceAccess = {
          queryRows: (context, sql, parameters) =>
            resource.readTransaction(context).queryRows(sql, parameters),
          execute: (context, sql, parameters) =>
            resource.writeTransaction(context).execute(sql, parameters),
        };
        const admission = yield* acquireAuthenticationAdmissionController();
        yield* resource.write((context) =>
          Effect.sync(() => {
            for (const statement of [
              ...[
                ...IDENTITY_PERSISTENCE_DEFINITIONS,
                AUTHENTICATION_SETTINGS_PERSISTENCE_DEFINITION,
                ...AUTHORITY_PERSISTENCE_DEFINITIONS,
                ...CREDENTIAL_PERSISTENCE_DEFINITIONS,
                ...CREDENTIAL_OS_ACCOUNT_PERSISTENCE_DEFINITIONS,
                CREDENTIAL_REPLACEMENT_PERSISTENCE_DEFINITION,
                ...AUDIT_PERSISTENCE_DEFINITIONS,
              ].map((definition) => definition.createStatement),
            ]) {
              resource.writeTransaction(context).execute(statement);
            }
            for (const definition of [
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
        const persistence = makeAuditPersistence({ resource, access });
        const append = (
          context: Parameters<typeof appendAuditRecord>[0],
          record: Parameters<typeof appendAuditRecord>[1]['record'],
        ) => {
          appendAuditRecord(context, { persistence, record });
        };
        const owner = createControlChangeOwner({
          activeGrants: noActiveGrants,
          proposalCompleters: {},
          resource,
          access,
          clock,
          runtimeInstanceId: runtime,
          appendAudit: append,
        });
        const decisions = createDecisionOwner({
          activeGrants: noActiveGrants,
          resource,
          sessions,
          access,
          credentials: createCredentialOwner({ access, scopes: ['books.read'] }),
          clock,
          runtimeInstanceId: runtime,
          appendAudit: append,
        });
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
            owner,
            decisions,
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
            installGlobalRoute: () =>
              Effect.runPromise(
                resource.write((context) =>
                  Effect.sync(() => {
                    commitEnrollmentGlobalRoute(context, {
                      access,
                      choice: 'global',
                      humanId: enrolledHuman,
                      attemptId: 'table-set-route',
                    });
                  }),
                ),
              ),
            query,
          }),
        );
      }),
    ),
  );
};

const issueBody = (idempotencyKey: string, displayName: string) => ({
  idempotencyKey,
  callerRequestId: `caller-${idempotencyKey}`,
  operationId: 'authority.control-change.create',
  operationContractDigest: digest,
  proposal: {
    kind: 'issue_credential' as const,
    principalKind: 'agent' as const,
    displayName,
    scopes: ['books.read'],
    expiresAt: '2027-01-01T00:00:00.000Z',
  },
});

const created = async (
  harness: Harness,
  body: unknown,
): Promise<ControlChangeRequest<ControlChangeProposalV2>> => {
  const result = await Effect.runPromise(harness.owner.create({ principal: agent, body }));
  if (result.kind !== 'accepted') throw new Error(`expected acceptance ${JSON.stringify(result)}`);
  return result.request;
};

const decideAccepted = async (
  harness: Harness,
  request: ControlChangeRequest<ControlChangeProposalV2>,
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
    requestId: 'table-set-decision',
    clientTimestamp: '2026-09-23T00:00:00.000Z',
  };
  const begun = await Effect.runPromise(
    harness.decisions.beginDecision({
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
  return Effect.runPromise(
    harness.decisions.decide({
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

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('control-change table set', () => {
  it('owners record an accepted request with its binding, invalidated assignment, and decision in the _v2 tables', async () => {
    await withV2Tables(async (harness) => {
      await harness.installGlobalRoute();
      const request = await created(harness, issueBody('idem-flow', 'Flow agent'));
      expect(request.assignment?.assignedHumanId).toBe('human-1');
      const decided = await decideAccepted(harness, request);
      expect(decided.kind).toBe('decided');
      expect(
        await harness.query(`SELECT state FROM ${CONTROL_CHANGE_V2_TABLES.requests} WHERE id = ?`, [
          request.id,
        ]),
      ).toStrictEqual([{ state: 'accepted' }]);
      expect(
        await harness.query(
          `SELECT idempotency_key FROM ${CONTROL_CHANGE_V2_TABLES.bindings} WHERE request_id = ?`,
          [request.id],
        ),
      ).toStrictEqual([{ idempotency_key: 'idem-flow' }]);
      expect(
        await harness.query(
          `SELECT assigned_human_id, cause, status FROM ${CONTROL_CHANGE_V2_TABLES.assignments} WHERE request_id = ?`,
          [request.id],
        ),
      ).toStrictEqual([
        { assigned_human_id: 'human-1', cause: 'initial_resolution', status: 'invalidated' },
      ]);
      expect(
        await harness.query(
          `SELECT outcome FROM ${CONTROL_CHANGE_V2_TABLES.decisions} WHERE request_id = ?`,
          [request.id],
        ),
      ).toStrictEqual([{ outcome: 'accepted' }]);
    });
  });
});
