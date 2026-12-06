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
import { NonHumanCredentialPrincipalContextSchema } from '@stendar/control/contracts/domain-envelopes';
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
  readHumanWorkspaceAuditView,
  type HumanWorkspaceAuditView,
} from '../../../../control/tests/support/audit-chain.js';
import { noActiveGrants } from '../../../../control/tests/support/control-change-no-active-grants.js';

const directories: string[] = [];
const secret = 'abcdefghijklmno';
const start = Date.UTC(2026, 8, 23);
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

const accept = async (owner: Harness['owner'], principal: unknown, body: unknown) => {
  const result = await Effect.runPromise(owner.create({ principal, body }));
  if (result.kind !== 'accepted') throw new Error(`expected acceptance ${JSON.stringify(result)}`);
  return result.request;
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
