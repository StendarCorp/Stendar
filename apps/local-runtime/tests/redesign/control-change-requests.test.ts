import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterEach, describe, expect, it, onTestFinished } from 'vitest';
import {
  AUDIT_PERSISTENCE_DEFINITIONS,
  appendAuditRecord,
  makeAuditPersistence,
} from '@stendar/control/audit/assembly';
import { ROUTE_REPLACE_OPERATION, routeMutationMaterial } from '@stendar/control/authority';
import {
  AUTHORITY_PERSISTENCE_DEFINITIONS,
  commitInitialRoutingGrant,
  runRouteChange,
  type AuthorityPersistenceAccess,
} from '@stendar/control/authority/assembly';
import {
  CONTROL_CHANGE_TERMS_DIGEST_PERSISTENCE_DEFINITIONS,
  CONTROL_CHANGE_V2_PERSISTENCE_DEFINITIONS,
  createControlChangeOwner,
} from '@stendar/control/authority/control-changes/assembly';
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
  AUTHENTICATION_SETTINGS_PERSISTENCE_DEFINITION,
  CHALLENGE_BEGIN_METHOD,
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
import { grantId, type RouteMutation, type RouteSelector } from '@stendar/control/authority';
import {
  initializeFreshSqliteProductDatabase,
  openSqliteProductDatabase,
} from '../../src/adapters/sqlite-product-database.js';
import { commitEnrolledPassphrase } from '../../../../control/tests/support/enrolled-passphrase.js';
import {
  expectOneWorkspaceCopyOfAuthorityRecord,
  readHumanWorkspaceAuditView,
  type HumanWorkspaceAuditView,
} from '../fixtures/redesign/audit-chain.js';
import { matching } from '../../../../tests/matchers.js';
import { noActiveGrants } from '../../../../control/tests/support/control-change-no-active-grants.js';

const directories: string[] = [];
const secret = 'abcdefghijklmno';
const start = Date.UTC(2026, 8, 23);
const approvalLifetimeMs = 24 * 60 * 60 * 1000;
const runtime = 'runtime-control-change';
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

const otherAgent = NonHumanCredentialPrincipalContextSchema.parse({
  ...agent,
  principalId: 'agent-2',
  credentialId: 'credential-agent-2',
});

const manager = HumanSessionPrincipalContextSchema.parse({
  kind: 'human-session',
  humanId: 'human-1',
  authenticator: { methodClass: 'secret-knowledge', strength: 'single-factor' },
  runtimeInstanceId: runtime,
  sessionId: 'session-manager',
  authenticatedAt: '2026-09-23T00:00:00.000Z',
  authorityEpoch: 1,
  workspaceId: 'default',
  scopes: ['approval_routing:manage'],
});

const issueInput = (idempotencyKey: string, displayName = 'Agent', scopes = ['books.read']) => ({
  idempotencyKey,
  callerRequestId: `caller-${idempotencyKey}`,
  operationId: 'authority.control-change.create',
  operationContractDigest: digest,
  proposal: {
    kind: 'issue_credential' as const,
    principalKind: 'agent' as const,
    displayName,
    scopes,
    expiresAt: '2027-01-01T00:00:00.000Z',
  },
});

const scopeInput = (
  idempotencyKey: string,
  scopes: readonly string[],
  credentialId = 'credential-target',
) => ({
  idempotencyKey,
  callerRequestId: `caller-${idempotencyKey}`,
  operationId: 'authority.control-change.create',
  operationContractDigest: digest,
  proposal: {
    kind: 'change_credential_scopes' as const,
    credentialId,
    scopes,
    expectedCredentialVersion: 1,
  },
});

const rawPublicKey = (publicKey: KeyObject): Uint8Array => {
  const der = publicKey.export({ format: 'der', type: 'spki' });
  return new Uint8Array(der.subarray(der.length - 32));
};

const signBytes = (message: Uint8Array, privateKey: KeyObject): Uint8Array =>
  new Uint8Array(sign(null, Buffer.from(message), privateKey));

const payloadDigest = (payload: Uint8Array): string =>
  createHash('sha256').update(payload).digest('hex');

const proofFor = (input: {
  readonly privateKey: KeyObject;
  readonly session: HumanSession;
  readonly payload: Uint8Array;
  readonly requestId: string;
}): SessionProof => {
  const fields = {
    runtimeInstanceId: input.session.runtimeInstanceId,
    sessionId: input.session.sessionId,
    use: { kind: 'method' as const, methodId: CHALLENGE_BEGIN_METHOD },
    payloadDigest: payloadDigest(input.payload),
    requestId: input.requestId,
    clientTimestamp: '2026-09-23T00:00:00.000Z',
  };
  return { ...fields, signature: signBytes(sessionProofSigningBytes(fields), input.privateKey) };
};

interface Harness {
  readonly databasePath: string;
  readonly owner: ReturnType<typeof createControlChangeOwner>;
  readonly clock: {
    readonly advance: (milliseconds: number) => void;
    readonly setStatus: (status: 'trusted' | 'clock_uncertain') => void;
  };
  readonly installRoute: (selector: RouteSelector, primaryHumanId?: string) => Promise<void>;
  readonly execute: (sql: string, parameters?: readonly unknown[]) => Promise<void>;
  readonly failAudit: { current: boolean };
  readonly auditView: (workspaceId: string) => Promise<HumanWorkspaceAuditView>;
}

const withControlChanges = async <A>(
  run: (harness: Harness) => Promise<A>,
  options?: { readonly grant?: boolean },
): Promise<A> => {
  const directory = mkdtempSync(join(tmpdir(), 'stendar-control-change-'));
  directories.push(directory);
  const databasePath = join(directory, 'product.sqlite');
  let wall = start;
  let status: 'trusted' | 'clock_uncertain' = 'trusted';
  const clock = {
    monotonicEpoch: () => Effect.succeed(monotonicEpoch('control-change-epoch')),
    monotonicNow: () => Effect.succeed(wall),
    wallClockNow: () => Effect.succeed(wall),
    withCheckpoint(observe) {
      return observe(() => this.readCheckpoint());
    },
    readCheckpoint: () =>
      Effect.succeed({
        wallClockMilliseconds: wall,
        monotonicMilliseconds: wall,
        monotonicEpoch: monotonicEpoch('control-change-epoch'),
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
        if (options?.grant !== false) {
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
        const { privateKey, publicKey } = generateKeyPairSync('ed25519');
        const begun = yield* sessions.beginAuthentication({
          humanId: enrolledHuman,
          clientPublicKey: rawPublicKey(publicKey),
        });
        if (begun.kind !== 'challenge')
          throw new Error(`expected authentication challenge ${JSON.stringify(begun)}`);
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
        if (authenticated.kind !== 'authenticated')
          throw new Error(`expected session ${JSON.stringify(authenticated)}`);
        const persistence = makeAuditPersistence({ resource, access });
        const failAudit = { current: false };
        const owner = createControlChangeOwner({
          activeGrants: noActiveGrants,
          resource,
          access,
          clock,
          runtimeInstanceId: runtime,
          appendAudit: (context, record) => {
            if (failAudit.current) throw new Error('audit failed');
            appendAuditRecord(context, { persistence, record });
          },
        });
        let requestNumber = 0;
        const installRoute = async (selector: RouteSelector, primaryHumanId = 'human-1') => {
          const mutation: RouteMutation = {
            operation: ROUTE_REPLACE_OPERATION,
            selector,
            expectedRevision: null,
            primaryHumanId,
            fallback: { kind: 'none' },
          };
          const material = routeMutationMaterial(mutation);
          if (material === null || typeof material !== 'object' || !('digest0' in material)) {
            throw new Error('expected route material');
          }
          requestNumber += 1;
          const payload = canonicalJsonBytes({
            materialVersions: material,
            operation: mutation.operation,
          });
          const proof = proofFor({
            privateKey,
            session: authenticated.session,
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
          if (challenge.kind !== 'challenge')
            throw new Error(`expected decision challenge ${JSON.stringify(challenge)}`);
          const signature = signBytes(
            decisionChallengeSigningBytes({
              challengeId: challenge.challengeId,
              challenge: challenge.challenge,
              operation: mutation.operation,
              materialVersions: material,
              humanId: authenticated.session.humanId,
              admissionEpoch: authenticated.session.admissionEpoch,
              runtimeInstanceId: authenticated.session.runtimeInstanceId,
            }),
            privateKey,
          );
          const replaced = await Effect.runPromise(
            runRouteChange({
              routeTransaction: sessions.resource,
              access,
              mutation,
              challenge: {
                challengeId: challenge.challengeId,
                humanId: authenticated.session.humanId,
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
                  sessionId: authenticated.session.sessionId,
                  callerClock: 'transaction-only',
                }),
              appendAudit: (context, record) => {
                appendAuditRecord(context, { persistence, record });
              },
              recordedAt: '2026-09-23T00:00:00.000Z',
            }),
          );
          if (replaced.kind !== 'replaced')
            throw new Error(`route was not replaced ${JSON.stringify(replaced)}`);
        };
        return yield* Effect.promise(() =>
          run({
            databasePath,
            owner,
            clock: {
              advance: (milliseconds) => {
                wall += milliseconds;
              },
              setStatus: (next) => {
                status = next;
              },
            },
            installRoute,
            execute: (sql, parameters) =>
              Effect.runPromise(
                resource.write((context) =>
                  Effect.sync(() => {
                    resource.writeTransaction(context).execute(sql, parameters);
                  }),
                ),
              ),
            failAudit,
            auditView: (workspaceId) =>
              readHumanWorkspaceAuditView({
                resource,
                access,
                stateDirectory: directory,
                workspaceId,
              }),
          }),
        );
      }),
    ),
  );
};

const controlChangeAuditEvidenceKeys = [
  'requestId',
  'recordVersion',
  'decisionEpoch',
  'category',
  'revisionDigest',
  'state',
  'stendarAttribution',
];

const accept = async (owner: Harness['owner'], principal: unknown, body: unknown) => {
  const result = await Effect.runPromise(owner.create({ principal, body }));
  if (result.kind !== 'accepted') throw new Error(`expected acceptance ${JSON.stringify(result)}`);
  return result.request;
};

const ownRequests = async (owner: Harness['owner'], principal: unknown) => {
  const listed = await Effect.runPromise(owner.listOwn(principal));
  if (listed.kind !== 'listed') throw new Error('expected the requester list');
  return listed.requests;
};

const reopen = async (databasePath: string) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const resource = yield* openSqliteProductDatabase({ databasePath, busyTimeoutMs: 2_000 });
        if (resource.kind !== 'healthy') throw new Error('expected healthy database');
        const owner = createControlChangeOwner({
          activeGrants: noActiveGrants,
          resource,
          access: {
            queryRows: (context, sql, parameters) =>
              resource.readTransaction(context).queryRows(sql, parameters),
            execute: (context, sql, parameters) =>
              resource.writeTransaction(context).execute(sql, parameters),
          },
          clock: {
            wallClockNow: () => Effect.succeed(start),
            readCheckpoint: () =>
              Effect.succeed({
                wallClockMilliseconds: start,
                monotonicMilliseconds: start,
                monotonicEpoch: monotonicEpoch('reopen-epoch'),
                status: 'trusted' as const,
                lastTrustedWallClockMilliseconds: start,
              }),
          },
          runtimeInstanceId: runtime,
          appendAudit: () => undefined,
        });
        const listed = yield* owner.listOwn(agent);
        if (listed.kind !== 'listed') throw new Error('expected the requester list');
        return listed.requests;
      }),
    ),
  );

const waitForOutput = (child: ChildProcess, marker: string): Promise<void> =>
  new Promise((resolve, reject) => {
    let output = '';
    const capture = (chunk: Buffer) => {
      output += chunk.toString('utf8');
      if (output.includes(marker)) {
        resolve();
      }
    };
    child.stdout?.on('data', capture);
    child.stderr?.on('data', capture);
    child.once('exit', (code, signal) => {
      reject(new Error(`child exited ${code ?? signal} before ${marker}: ${output}`));
    });
  });

afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

describe('control-change requests', () => {
  it('assigns version 1 from a global route, stays destination-unavailable without one, and retries routing once', async () => {
    await withControlChanges(async ({ owner, installRoute }) => {
      const unrouted = await accept(owner, agent, issueInput('idem-unrouted', 'Unrouted'));
      expect(unrouted.state).toBe('pending');
      expect(unrouted.pendingReason).toBe('approval_destination_unavailable');
      expect(unrouted.assignment).toBeNull();
      expect(unrouted.expiresAt).toBe('2026-09-24T00:00:00.000Z');
      expect(unrouted.revisionDigest).toBe(
        'c6aed7877706a96efe2a04deabdfdf22530aa97e9598c0bca35c3879c7265316',
      );
      const beforeRoute = await Effect.runPromise(
        owner.retryRouting({
          principal: manager,
          body: {
            requestId: unrouted.id,
            expectedRecordVersion: unrouted.recordVersion,
            expectedRevisionDigest: unrouted.revisionDigest,
          },
        }),
      );
      expect(beforeRoute.kind).toBe('unavailable');
      await installRoute({ kind: 'global' });
      const routed = await accept(owner, agent, issueInput('idem-routed', 'Routed'));
      expect(routed.assignment).toMatchObject({
        version: 1,
        selectorKey: 'global',
        routeRevision: 1,
        assignedHumanId: 'human-1',
        humanAuthorityEpoch: 1,
        cause: 'initial_resolution',
        status: 'active',
        runtimeInstanceId: runtime,
      });
      const retried = await Effect.runPromise(
        owner.retryRouting({
          principal: manager,
          body: {
            requestId: unrouted.id,
            expectedRecordVersion: 1,
            expectedRevisionDigest: unrouted.revisionDigest,
          },
        }),
      );
      expect(retried.kind).toBe('assigned');
      if (retried.kind !== 'assigned') return;
      expect(retried.request.assignment).toMatchObject({
        version: 1,
        selectorKey: 'global',
        routeRevision: 1,
        assignedHumanId: 'human-1',
        cause: 'retry_routing',
        status: 'active',
      });
      expect(retried.request.recordVersion).toBe(2);
      const again = await Effect.runPromise(
        owner.retryRouting({
          principal: manager,
          body: {
            requestId: unrouted.id,
            expectedRecordVersion: 2,
            expectedRevisionDigest: unrouted.revisionDigest,
          },
        }),
      );
      expect(again.kind).toBe('assignment-exists');
      expect(await ownRequests(owner, agent)).toHaveLength(2);
    });
  });

  it('returns the same request for one idempotency binding, rejects a different intent, and hides recovery from another principal', async () => {
    await withControlChanges(async ({ owner }) => {
      const created = await accept(owner, agent, issueInput('idem-same', 'Same'));
      const replay = await accept(owner, agent, issueInput('idem-same', 'Same'));
      expect(replay.id).toBe(created.id);
      const mismatch = await Effect.runPromise(
        owner.create({ principal: agent, body: issueInput('idem-same', 'Different') }),
      );
      expect(mismatch).toEqual({ kind: 'rejected', reason: 'idempotency-mismatch' });
      expect(await ownRequests(owner, agent)).toHaveLength(1);
      const recovered = await Effect.runPromise(
        owner.recover({
          principal: agent,
          body: { operationId: 'authority.control-change.create', idempotencyKey: 'idem-same' },
        }),
      );
      expect(recovered).toEqual({
        kind: 'recovered',
        requestId: created.id,
        recordVersion: created.recordVersion,
      });
      expect(
        await Effect.runPromise(
          owner.recover({
            principal: otherAgent,
            body: { operationId: 'authority.control-change.create', idempotencyKey: 'idem-same' },
          }),
        ),
      ).toEqual({ kind: 'unknown' });
    });
  });

  it('rejects a repeated key under a changed operation contract digest as an idempotency mismatch and keeps one request that recover still finds', async () => {
    await withControlChanges(async ({ owner }) => {
      const created = await accept(owner, agent, issueInput('idem-upgraded', 'Same'));

      const upgraded = await Effect.runPromise(
        owner.create({
          principal: agent,
          body: { ...issueInput('idem-upgraded', 'Same'), operationContractDigest: 'd'.repeat(64) },
        }),
      );

      expect(upgraded).toEqual({ kind: 'rejected', reason: 'idempotency-mismatch' });
      expect((await ownRequests(owner, agent)).map((request) => request.id)).toEqual([created.id]);
      expect(
        await Effect.runPromise(
          owner.recover({
            principal: agent,
            body: {
              operationId: 'authority.control-change.create',
              idempotencyKey: 'idem-upgraded',
            },
          }),
        ),
      ).toEqual({ kind: 'recovered', requestId: created.id, recordVersion: created.recordVersion });
    });
  });

  it('rejects a ninth pending agent request and coalesces a duplicate intent onto the existing request', async () => {
    await withControlChanges(async ({ owner }) => {
      const created = [];
      for (let index = 0; index < 8; index += 1) {
        created.push(await accept(owner, agent, issueInput(`idem-${index}`, `Agent ${index}`)));
      }
      const duplicate = await accept(owner, agent, issueInput('idem-duplicate', 'Agent 0'));
      expect(duplicate.id).toBe(created[0]?.id);
      const ninth = await Effect.runPromise(
        owner.create({ principal: agent, body: issueInput('idem-9', 'Agent 9') }),
      );
      expect(ninth).toEqual({ kind: 'rejected', reason: 'admission-limited', limit: 'principal' });
      expect(await ownRequests(owner, agent)).toHaveLength(8);
    });
  });

  it('coalesces an agent request onto its pending request for the same credential when the expiry is spelled in another zone and the scopes come in another order', async () => {
    await withControlChanges(async ({ owner }) => {
      const first = await accept(
        owner,
        agent,
        issueInput('idem-first', 'Agent', ['audit.read', 'books.read']),
      );
      const respelled = issueInput('idem-respelled', 'Agent', ['books.read', 'audit.read']);
      const again = await accept(owner, agent, {
        ...respelled,
        proposal: { ...respelled.proposal, expiresAt: '2027-01-01T01:00:00+01:00' },
      });

      expect(again.id).toBe(first.id);
      expect(await ownRequests(owner, agent)).toHaveLength(1);
    });
  });

  it('makes requester withdrawal terminal, invalidates the assignment, and forbids another principal', async () => {
    await withControlChanges(async ({ owner, installRoute }) => {
      await installRoute({ kind: 'global' });
      const created = await accept(owner, agent, issueInput('idem-withdraw'));
      const forbidden = await Effect.runPromise(owner.withdraw(otherAgent, created.id));
      expect(forbidden).toEqual({ kind: 'forbidden' });
      const assignedForbidden = await Effect.runPromise(owner.withdraw(manager, created.id));
      expect(assignedForbidden).toEqual({ kind: 'forbidden' });
      const withdrawn = await Effect.runPromise(owner.withdraw(agent, created.id));
      expect(withdrawn.kind).toBe('requester_withdrawn');
      if (withdrawn.kind !== 'requester_withdrawn') return;
      expect(withdrawn.request.state).toBe('requester_withdrawn');
      expect(withdrawn.request.decisionEpoch).toBe(2);
      expect(withdrawn.request.assignment).toMatchObject({ status: 'invalidated', version: 1 });
      const replay = await Effect.runPromise(owner.withdraw(agent, created.id));
      expect(replay.kind).toBe('requester_withdrawn');
      if (replay.kind !== 'requester_withdrawn') return;
      expect(replay.request.decisionEpoch).toBe(2);
      expect(await Effect.runPromise(owner.read(otherAgent, created.id))).toEqual({
        kind: 'unknown',
      });
      expect(await Effect.runPromise(owner.read(manager, created.id))).toMatchObject({
        kind: 'visible',
        request: { state: 'requester_withdrawn' },
      });
    });
  });

  it('lets the default workspace human read and export a workspace copy of each create, assign, withdraw, and expire record that names its authority record', async () => {
    await withControlChanges(async ({ owner, clock, installRoute, auditView }) => {
      const unrouted = await accept(owner, agent, issueInput('idem-copy-unrouted', 'Unrouted'));
      await installRoute({ kind: 'global' });
      const assigned = await Effect.runPromise(
        owner.retryRouting({
          principal: manager,
          body: {
            requestId: unrouted.id,
            expectedRecordVersion: unrouted.recordVersion,
            expectedRevisionDigest: unrouted.revisionDigest,
          },
        }),
      );
      expect(assigned.kind).toBe('assigned');
      const withdrawn = await Effect.runPromise(owner.withdraw(agent, unrouted.id));
      expect(withdrawn.kind).toBe('requester_withdrawn');
      const expiring = await accept(owner, agent, issueInput('idem-copy-expiry', 'Expiring'));
      clock.advance(approvalLifetimeMs + 1_000);
      expect(await Effect.runPromise(owner.read(agent, expiring.id))).toMatchObject({
        kind: 'visible',
        request: { state: 'approval_expired' },
      });
      const view = await auditView('default');

      for (const [eventType, requestId] of [
        ['authority.control-change.create', unrouted.id],
        ['authority.control-change.assign', unrouted.id],
        ['authority.control-change.withdraw', unrouted.id],
        ['authority.control-change.create', expiring.id],
        ['authority.control-change.expire', expiring.id],
      ] as const) {
        expectOneWorkspaceCopyOfAuthorityRecord(view, {
          workspaceId: 'default',
          eventType,
          evidence: { requestId },
          authorityEvidenceKeys: controlChangeAuditEvidenceKeys,
        });
      }
    });
  });

  it('names the principal that asked, routed, or withdrew in both copies of each control-change record, and no one for an expiry', async () => {
    await withControlChanges(async ({ owner, clock, installRoute, auditView }) => {
      const unrouted = await accept(owner, agent, issueInput('idem-actor-unrouted', 'Unrouted'));
      await installRoute({ kind: 'global' });
      const assigned = await Effect.runPromise(
        owner.retryRouting({
          principal: manager,
          body: {
            requestId: unrouted.id,
            expectedRecordVersion: unrouted.recordVersion,
            expectedRevisionDigest: unrouted.revisionDigest,
          },
        }),
      );
      expect(assigned.kind).toBe('assigned');
      const withdrawn = await Effect.runPromise(owner.withdraw(agent, unrouted.id));
      expect(withdrawn.kind).toBe('requester_withdrawn');
      const asked = await accept(owner, manager, issueInput('idem-actor-human', 'Asked'));
      clock.advance(approvalLifetimeMs + 1_000);
      expect(await Effect.runPromise(owner.read(manager, asked.id))).toMatchObject({
        kind: 'visible',
        request: { state: 'approval_expired' },
      });
      const { chain } = await auditView('default');
      const actorsOf = (eventType: string, requestId: string) =>
        chain
          .filter(
            ({ eventType: recorded, evidence }) =>
              recorded === eventType &&
              typeof evidence === 'object' &&
              evidence !== null &&
              'requestId' in evidence &&
              evidence.requestId === requestId,
          )
          .map((record) => [record.scope, record.actorId]);

      expect(actorsOf('authority.control-change.create', unrouted.id)).toEqual([
        ['authority', 'agent-1'],
        ['default', 'agent-1'],
      ]);
      expect(actorsOf('authority.control-change.assign', unrouted.id)).toEqual([
        ['authority', 'human-1'],
        ['default', 'human-1'],
      ]);
      expect(actorsOf('authority.control-change.withdraw', unrouted.id)).toEqual([
        ['authority', 'agent-1'],
        ['default', 'agent-1'],
      ]);
      expect(actorsOf('authority.control-change.create', asked.id)).toEqual([
        ['authority', 'human-1'],
        ['default', 'human-1'],
      ]);
      expect(actorsOf('authority.control-change.expire', asked.id)).toEqual([
        ['authority', null],
        ['default', null],
      ]);
    });
  });

  it('expires a request one second after the 24-hour deadline before acceptance can begin', async () => {
    await withControlChanges(async ({ owner, clock, installRoute }) => {
      await installRoute({ kind: 'global' });
      const created = await accept(owner, agent, issueInput('idem-expiry'));
      clock.advance(approvalLifetimeMs - 1);
      const stillPending = await Effect.runPromise(owner.read(agent, created.id));
      expect(stillPending).toMatchObject({ kind: 'visible', request: { state: 'pending' } });
      clock.advance(1_001);
      const expired = await Effect.runPromise(owner.read(agent, created.id));
      expect(expired).toMatchObject({
        kind: 'visible',
        request: { state: 'approval_expired', decisionEpoch: 2 },
      });
      const acceptance = await Effect.runPromise(owner.acceptControlChange(agent, created.id));
      expect(acceptance.kind).toBe('approval_expired');
      const repeated = await Effect.runPromise(owner.acceptControlChange(manager, created.id));
      expect(repeated).toMatchObject({
        kind: 'approval_expired',
        request: { decisionEpoch: 2, assignment: { status: 'invalidated' } },
      });
    });
  });

  it('stores the category derived from the kind and rejects a supplied category without writing', async () => {
    await withControlChanges(async ({ owner }) => {
      const issued = await accept(owner, agent, issueInput('idem-issue'));
      const scopes = await accept(owner, agent, scopeInput('idem-scopes', ['books.read']));
      const grant = await accept(owner, agent, {
        idempotencyKey: 'idem-grant',
        callerRequestId: 'caller-idem-grant',
        operationId: 'authority.control-change.create',
        operationContractDigest: digest,
        proposal: {
          kind: 'change_route_management_grant',
          targetHumanId: 'human-1',
          change: 'grant',
          expectedGrantVersion: 1,
        },
      });
      expect(issued.category).toBe('integration_access');
      expect(scopes.category).toBe('integration_access');
      expect(grant.category).toBe('financial_authority');
      expect(issued.disclosureDigest).toBe(
        '28a1b9106bee8f768ff372443bbfc06a9d5c44ffe107d2e577c20bb260327a40',
      );
      const rejected = await Effect.runPromise(
        owner.create({
          principal: agent,
          body: { ...issueInput('idem-category'), category: 'policy' },
        }),
      );
      expect(rejected).toEqual({ kind: 'rejected', reason: 'invalid-request' });
      expect(await ownRequests(owner, agent)).toHaveLength(3);
    });
  });

  it('prefers the control-change category route and does not fall through an inactive category destination', async () => {
    await withControlChanges(async ({ owner, installRoute, execute }) => {
      await execute(
        "INSERT INTO stendar_identity_humans (id, display_name, authority_state, authority_epoch, created_at) VALUES ('human-2', 'Second', 'active', 1, '2026-09-23T00:00:00.000Z')",
      );
      await installRoute({ kind: 'control_change_category', category: 'integration_access' });
      await installRoute({ kind: 'global' }, 'human-2');
      const preferred = await accept(owner, agent, issueInput('idem-category-route'));
      expect(preferred.assignment).toMatchObject({
        selectorKey: 'control_change_category:integration_access',
        assignedHumanId: 'human-1',
        routeRevision: 1,
      });
      await execute(
        "UPDATE stendar_identity_humans SET authority_state = 'inactive', authority_epoch = 2 WHERE id = 'human-1'",
      );
      const blocked = await accept(owner, agent, issueInput('idem-blocked', 'Blocked'));
      expect(blocked.pendingReason).toBe('approval_destination_unavailable');
      expect(blocked.assignment).toBeNull();
    });
  });

  it('rejects the fifth pending scope change for one credential and still coalesces a duplicate', async () => {
    await withControlChanges(async ({ owner }) => {
      const first = await accept(owner, agent, scopeInput('scope-1', ['books.read']));
      await accept(owner, agent, scopeInput('scope-2', ['books.write']));
      await accept(owner, agent, scopeInput('scope-3', ['audit.read']));
      await accept(owner, agent, scopeInput('scope-4', ['audit.write']));
      const fifth = await Effect.runPromise(
        owner.create({ principal: agent, body: scopeInput('scope-5', ['credentials.read']) }),
      );
      expect(fifth).toEqual({ kind: 'rejected', reason: 'admission-limited', limit: 'credential' });
      expect(
        await Effect.runPromise(
          owner.create({
            principal: otherAgent,
            body: scopeInput('scope-other', ['books.read']),
          }),
        ),
      ).toEqual({ kind: 'rejected', reason: 'admission-limited', limit: 'credential' });
      const moved = await accept(
        owner,
        otherAgent,
        scopeInput('scope-moved', ['books.read'], 'credential-other'),
      );
      expect(moved.proposal).toMatchObject({ credentialId: 'credential-other' });
      const duplicate = await accept(owner, agent, scopeInput('scope-again', ['books.read']));
      expect(duplicate.id).toBe(first.id);
      const issued = await accept(owner, agent, issueInput('idem-still-open'));
      expect(issued.category).toBe('integration_access');
    });
  });

  it('does not apply the agent pending limit to a human requester', async () => {
    await withControlChanges(async ({ owner }) => {
      for (let index = 0; index < 9; index += 1) {
        await accept(owner, manager, issueInput(`human-${index}`, `Human ${index}`));
      }
      expect(await ownRequests(owner, manager)).toHaveLength(9);
    });
  });

  it('frees the pending limit after trusted time expires the requests that filled it', async () => {
    await withControlChanges(async ({ owner, clock }) => {
      for (let index = 0; index < 8; index += 1) {
        await accept(owner, agent, issueInput(`idem-old-${index}`, `Old ${index}`));
      }
      clock.advance(approvalLifetimeMs + 1_000);
      const fresh = await accept(owner, agent, issueInput('idem-fresh', 'Fresh'));
      expect(fresh.state).toBe('pending');
      const listed = await ownRequests(owner, agent);
      expect(listed.filter((request) => request.state === 'pending')).toEqual([fresh]);
      expect(listed.filter((request) => request.state === 'approval_expired')).toHaveLength(8);
    });
  });

  it('frees the credential limit after trusted time expires the scope changes that filled it', async () => {
    await withControlChanges(async ({ owner, clock }) => {
      for (let index = 0; index < 4; index += 1) {
        await accept(owner, agent, scopeInput(`scope-old-${index}`, [`books.read${index}`]));
      }
      clock.advance(approvalLifetimeMs + 1_000);
      const fresh = await accept(owner, otherAgent, scopeInput('scope-fresh', ['books.write']));
      expect(fresh.state).toBe('pending');
      expect(fresh.proposal).toMatchObject({ credentialId: 'credential-target' });
    });
  });

  it('refuses a new request while trusted time is uncertain and still replays a binding', async () => {
    await withControlChanges(async ({ owner, clock }) => {
      clock.setStatus('clock_uncertain');
      expect(
        await Effect.runPromise(owner.create({ principal: agent, body: issueInput('idem-blind') })),
      ).toEqual({ kind: 'rejected', reason: 'clock-uncertain' });
      clock.setStatus('trusted');
      const created = await accept(owner, agent, issueInput('idem-held', 'Held'));
      clock.setStatus('clock_uncertain');
      const replay = await accept(owner, agent, issueInput('idem-held', 'Held'));
      expect(replay.id).toBe(created.id);
      expect(replay.state).toBe('pending');
      expect(
        await Effect.runPromise(
          owner.create({ principal: agent, body: issueInput('idem-next', 'Next') }),
        ),
      ).toEqual({ kind: 'rejected', reason: 'clock-uncertain' });
      clock.setStatus('trusted');
      expect(await ownRequests(owner, agent)).toEqual([
        matching.objectContaining({ id: created.id, state: 'pending' }),
      ]);
    });
  });

  it('does not expire a due request while trusted time is uncertain', async () => {
    await withControlChanges(async ({ owner, clock }) => {
      const created = await accept(owner, agent, issueInput('idem-uncertain'));
      clock.advance(approvalLifetimeMs + 1_000);
      clock.setStatus('clock_uncertain');
      expect(await Effect.runPromise(owner.read(agent, created.id))).toMatchObject({
        kind: 'visible',
        request: { state: 'pending', recordVersion: 1 },
      });
      clock.setStatus('trusted');
      expect(await Effect.runPromise(owner.read(agent, created.id))).toMatchObject({
        kind: 'visible',
        request: { state: 'approval_expired' },
      });
    });
  });

  it('records approval expiry instead of withdrawal when the deadline is already due', async () => {
    await withControlChanges(async ({ owner, clock, installRoute }) => {
      await installRoute({ kind: 'global' });
      const created = await accept(owner, agent, issueInput('idem-due'));
      clock.advance(approvalLifetimeMs + 1_000);
      const withdrawn = await Effect.runPromise(owner.withdraw(agent, created.id));
      expect(withdrawn.kind).toBe('approval_expired');
      if (withdrawn.kind !== 'approval_expired') return;
      expect(withdrawn.request.state).toBe('approval_expired');
      expect(withdrawn.request.assignment?.status).toBe('invalidated');
      expect(withdrawn.request.decisionEpoch).toBe(2);
    });
  });

  it('rejects stale retry routing without creating an assignment', async () => {
    await withControlChanges(async ({ owner, installRoute }) => {
      const created = await accept(owner, agent, issueInput('idem-stale'));
      await installRoute({ kind: 'global' });
      const stale = await Effect.runPromise(
        owner.retryRouting({
          principal: manager,
          body: {
            requestId: created.id,
            expectedRecordVersion: 1,
            expectedRevisionDigest: 'c'.repeat(64),
          },
        }),
      );
      expect(stale.kind).toBe('stale');
      expect(await Effect.runPromise(owner.read(agent, created.id))).toMatchObject({
        kind: 'visible',
        request: { assignment: null, recordVersion: 1 },
      });
    });
  });

  it('hides an unassigned request from a human without approval_routing:manage and forbids the requester', async () => {
    await withControlChanges(
      async ({ owner }) => {
        const created = await accept(owner, agent, issueInput('idem-nogrant'));
        expect(
          await Effect.runPromise(
            owner.retryRouting({
              principal: manager,
              body: {
                requestId: created.id,
                expectedRecordVersion: 1,
                expectedRevisionDigest: created.revisionDigest,
              },
            }),
          ),
        ).toEqual({ kind: 'unknown' });
        expect(
          await Effect.runPromise(
            owner.retryRouting({
              principal: agent,
              body: {
                requestId: created.id,
                expectedRecordVersion: 1,
                expectedRevisionDigest: created.revisionDigest,
              },
            }),
          ),
        ).toEqual({ kind: 'forbidden' });
        expect(await Effect.runPromise(owner.read(agent, created.id))).toMatchObject({
          kind: 'visible',
          request: { assignment: null, recordVersion: 1 },
        });
      },
      { grant: false },
    );
  });

  it('keeps one request when overlapping creates share an idempotency key', async () => {
    await withControlChanges(async ({ owner }) => {
      const [first, second] = await Promise.all([
        Effect.runPromise(
          owner.create({ principal: agent, body: issueInput('idem-race', 'Race') }),
        ),
        Effect.runPromise(
          owner.create({ principal: agent, body: issueInput('idem-race', 'Race') }),
        ),
      ]);
      expect(first.kind).toBe('accepted');
      expect(second.kind).toBe('accepted');
      if (first.kind !== 'accepted' || second.kind !== 'accepted') return;
      expect(second.request.id).toBe(first.request.id);
      expect(await ownRequests(owner, agent)).toHaveLength(1);
    });
  });

  it('admits only one request when two creates race at the pending limit', async () => {
    await withControlChanges(async ({ owner }) => {
      for (let index = 0; index < 7; index += 1) {
        await accept(owner, agent, issueInput(`idem-fill-${index}`, `Fill ${index}`));
      }
      const [seventh, eighth] = await Promise.all([
        Effect.runPromise(
          owner.create({ principal: agent, body: issueInput('idem-seven', 'Seven') }),
        ),
        Effect.runPromise(
          owner.create({ principal: agent, body: issueInput('idem-eight', 'Eight') }),
        ),
      ]);
      const admitted = [seventh, eighth].filter((result) => result.kind === 'accepted');
      const limited = [seventh, eighth].filter(
        (result) => result.kind === 'rejected' && result.reason === 'admission-limited',
      );
      expect(admitted).toHaveLength(1);
      expect(limited).toHaveLength(1);
      expect(await ownRequests(owner, agent)).toHaveLength(8);
    });
  });

  it('rolls back a create when audit append fails and keeps the request after the connection closes', async () => {
    const databasePath = await withControlChanges(
      async ({ owner, failAudit, databasePath: path }) => {
        failAudit.current = true;
        await expect(
          Effect.runPromise(owner.create({ principal: agent, body: issueInput('idem-audit') })),
        ).rejects.toThrow('audit failed');
        failAudit.current = false;
        expect(await ownRequests(owner, agent)).toEqual([]);
        await accept(owner, agent, issueInput('idem-kept', 'Kept'));
        return path;
      },
    );
    const persisted = await reopen(databasePath);
    expect(persisted).toMatchObject([{ proposal: { displayName: 'Kept' }, state: 'pending' }]);
  });

  it('rolls back a create and its authority record when the workspace copy cannot be appended', async () => {
    await withControlChanges(async ({ owner, execute, auditView }) => {
      await execute(
        "CREATE TRIGGER fail_workspace_audit_insert BEFORE INSERT ON stendar_audit_records WHEN NEW.scope = 'default' BEGIN SELECT RAISE(ABORT, 'injected workspace audit fault'); END",
      );
      await expect(
        Effect.runPromise(owner.create({ principal: agent, body: issueInput('idem-copy-fault') })),
      ).rejects.toMatchObject({ _tag: 'StorageTransactionError' });
      expect(await ownRequests(owner, agent)).toEqual([]);
      expect((await auditView('default')).chain).toEqual([]);
    });
  });

  it('discards an uncommitted create when the writing process is killed', async () => {
    const databasePath = await withControlChanges(async ({ databasePath: path, owner }) => {
      await accept(owner, agent, issueInput('idem-durable', 'Durable'));
      return path;
    });
    const child = spawn(
      process.execPath,
      [
        '--import',
        'tsx',
        new URL('./control-change-crash-child.ts', import.meta.url).pathname,
        databasePath,
      ],
      { cwd: new URL('.', import.meta.url).pathname, stdio: ['pipe', 'pipe', 'pipe'] },
    );
    onTestFinished(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    });
    await waitForOutput(child, 'held');
    child.kill('SIGKILL');
    await new Promise<void>((resolve) => {
      child.once('exit', () => resolve());
    });
    const persisted = await reopen(databasePath);
    expect(persisted).toMatchObject([{ proposal: { displayName: 'Durable' } }]);
    expect(persisted).toHaveLength(1);
  });
});
