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
import {
  ROUTE_REPLACE_OPERATION,
  grantId,
  routeMutationMaterial,
  type RouteFallback,
  type RouteMutation,
} from '@stendar/control/authority';
import {
  AUTHORITY_PERSISTENCE_DEFINITIONS,
  commitInitialRoutingGrant,
  createAuthorityOwner,
  runRouteChange,
  type RouteChallengeRefusal,
  type AuthorityPersistenceAccess,
} from '@stendar/control/authority/assembly';
import { canonicalJsonBytes } from '@stendar/control/contracts';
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
import {
  initializeFreshSqliteProductDatabase,
  openSqliteProductDatabase,
  type SqliteProductDatabaseResource,
} from '../../src/adapters/sqlite-product-database.js';
import { commitEnrolledPassphrase } from '../../../../control/tests/support/enrolled-passphrase.js';
import {
  readHumanWorkspaceAuditView,
  type HumanWorkspaceAuditView,
} from '../../../../control/tests/support/audit-chain.js';

const directories: string[] = [];
const secret = 'abcdefghijklmno';
const start = Date.UTC(2026, 8, 23);
const runtime = 'runtime-authority';
const recordedAt = '2026-09-24T00:00:00.000Z';
const initialGrant = grantId('grant-initial');
const enrolledHuman = humanId('human-1');

const rawPublicKey = (publicKey: KeyObject): Uint8Array => {
  const der = publicKey.export({ format: 'der', type: 'spki' });
  return new Uint8Array(der.subarray(der.length - 32));
};

const signBytes = (message: Uint8Array, privateKey: KeyObject): Uint8Array =>
  new Uint8Array(sign(null, Buffer.from(message), privateKey));

const digest = (payload: Uint8Array): string => createHash('sha256').update(payload).digest('hex');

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
    payloadDigest: digest(input.payload),
    requestId: input.requestId,
    clientTimestamp: '2026-09-23T00:00:00.000Z',
  };
  return { ...fields, signature: signBytes(sessionProofSigningBytes(fields), input.privateKey) };
};

const replaceGlobal = (
  expectedRevision: number | null,
  fallback: RouteFallback = { kind: 'none' },
  primaryHumanId = 'human-1',
): RouteMutation => ({
  operation: ROUTE_REPLACE_OPERATION,
  selector: { kind: 'global' },
  expectedRevision,
  primaryHumanId,
  fallback,
});

interface AuthorityContext {
  readonly databasePath: string;
  readonly resource: SqliteProductDatabaseResource;
  readonly owner: ReturnType<typeof createAuthorityOwner>;
  readonly sessions: HumanSessionService;
  readonly session: HumanSession;
  readonly privateKey: KeyObject;
  readonly apply: (
    mutation: RouteMutation,
    audit?: 'commit' | 'fail',
  ) => Promise<import('@stendar/control/authority').RouteChangeResult | RouteChallengeRefusal>;
  readonly prepare: (
    mutation: RouteMutation,
    presented?: RouteMutation,
  ) => Promise<{
    readonly run: (
      audit?: 'commit' | 'fail',
    ) => Effect.Effect<
      import('@stendar/control/authority').RouteChangeResult | RouteChallengeRefusal,
      Error
    >;
  }>;
  readonly auditCount: () => Promise<number>;
  readonly auditView: (workspaceId: string) => Promise<HumanWorkspaceAuditView>;
  readonly execute: (sql: string, parameters?: readonly unknown[]) => Promise<void>;
}

const withAuthority = async <A>(
  run: (context: AuthorityContext) => Promise<A>,
  options?: { readonly grant?: boolean },
): Promise<A> => {
  const directory = mkdtempSync(join(tmpdir(), 'stendar-authority-'));
  directories.push(directory);
  const databasePath = join(directory, 'product.sqlite');
  const wallClockMilliseconds = start;
  const clock: TrustedClockResource = {
    monotonicEpoch: () => Effect.succeed(monotonicEpoch('authority-test-epoch')),
    monotonicNow: () => Effect.succeed(wallClockMilliseconds),
    wallClockNow: () => Effect.succeed(wallClockMilliseconds),
    withCheckpoint(observe) {
      return observe(() => this.readCheckpoint());
    },
    readCheckpoint: () =>
      Effect.succeed({
        wallClockMilliseconds,
        monotonicMilliseconds: wallClockMilliseconds,
        monotonicEpoch: monotonicEpoch('authority-test-epoch'),
        status: 'trusted',
        lastTrustedWallClockMilliseconds: wallClockMilliseconds,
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
            ]) {
              resource.writeTransaction(context).execute(definition.createStatement);
            }
          }),
        );
        const identity = createIdentityOwner({
          resource,
          access,
          derivation,
          clock,
          admission,
        });
        yield* resource.write((context) =>
          Effect.sync(() => {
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
        yield* commitEnrolledPassphrase({
          resource,
          access,
          derivation,
          humanId: enrolledHuman,
          secret,
        });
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
        if (authenticated.kind !== 'authenticated') {
          throw new Error(`expected session ${JSON.stringify(authenticated)}`);
        }
        const session = authenticated.session;
        const signingKey = privateKey;
        if (options?.grant !== false) {
          yield* resource.write((context) =>
            Effect.sync(() => {
              commitInitialRoutingGrant(context, {
                access,
                grantId: initialGrant,
                humanId: enrolledHuman,
              });
            }),
          );
        }
        yield* resource.write((context) =>
          Effect.sync(() => {
            for (const definition of AUDIT_PERSISTENCE_DEFINITIONS) {
              resource.writeTransaction(context).execute(definition.createStatement);
            }
          }),
        );
        const persistence = makeAuditPersistence({ resource, access });
        const owner = createAuthorityOwner({ resource, access });
        let requestNumber = 0;
        const materialOf = (mutation: RouteMutation) => {
          const material = routeMutationMaterial(mutation);
          return material !== null && typeof material === 'object' && 'digest0' in material
            ? material
            : { digest0: 0 };
        };
        const prepare = async (mutation: RouteMutation, presented: RouteMutation = mutation) => {
          const materialVersions = materialOf(mutation);
          requestNumber += 1;
          const payload = canonicalJsonBytes({
            materialVersions,
            operation: mutation.operation,
          });
          const proof = proofFor({
            privateKey: signingKey,
            session,
            payload,
            requestId: `route-${requestNumber}`,
          });
          const challenge = await Effect.runPromise(
            sessions.beginChallenge({
              proof,
              payload,
              operation: mutation.operation,
              materialVersions,
            }),
          );
          if (challenge.kind !== 'challenge')
            throw new Error(`expected decision challenge ${JSON.stringify(challenge)}`);
          const signature = signBytes(
            decisionChallengeSigningBytes({
              challengeId: challenge.challengeId,
              challenge: challenge.challenge,
              operation: mutation.operation,
              materialVersions,
              humanId: session.humanId,
              admissionEpoch: session.admissionEpoch,
              runtimeInstanceId: session.runtimeInstanceId,
            }),
            signingKey,
          );
          return {
            run: (audit: 'commit' | 'fail' = 'commit') =>
              runRouteChange({
                routeTransaction: sessions.resource,
                access,
                mutation: presented,
                challenge: {
                  challengeId: challenge.challengeId,
                  humanId: session.humanId,
                  operation: presented.operation,
                  materialVersions: materialOf(presented),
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
                  if (audit === 'fail') throw new Error('audit failed');
                  appendAuditRecord(context, { persistence, record });
                },
                recordedAt,
              }),
          };
        };
        const apply = async (mutation: RouteMutation, audit: 'commit' | 'fail' = 'commit') => {
          const prepared = await prepare(mutation);
          return Effect.runPromise(prepared.run(audit));
        };
        return yield* Effect.promise(() =>
          run({
            databasePath,
            resource,
            owner,
            sessions,
            session,
            privateKey: signingKey,
            apply,
            prepare,
            auditCount: async () =>
              (await Effect.runPromise(persistence.read({ scope: 'authority', limit: 50 }))).records
                .length,
            auditView: (workspaceId) =>
              readHumanWorkspaceAuditView({
                resource,
                access,
                stateDirectory: directory,
                workspaceId,
              }),
            execute: (sql, parameters) =>
              Effect.runPromise(
                resource.write((context) =>
                  Effect.sync(() => {
                    resource.writeTransaction(context).execute(sql, parameters);
                  }),
                ),
              ),
          }),
        );
      }),
    ),
  );
};

const readClosed = async (databasePath: string) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const resource = yield* openSqliteProductDatabase({ databasePath, busyTimeoutMs: 2_000 });
        if (resource.kind !== 'healthy') throw new Error('expected healthy database');
        const owner = createAuthorityOwner({
          resource,
          access: {
            queryRows: (context, sql, parameters) =>
              resource.readTransaction(context).queryRows(sql, parameters),
            execute: (context, sql, parameters) =>
              resource.writeTransaction(context).execute(sql, parameters),
          },
        });
        return {
          grants: yield* owner.readGrants(enrolledHuman),
          routes: yield* owner.listRoutes(),
          history: yield* owner.readRouteHistory({ kind: 'global' }),
        };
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

describe('authority grants and routes', () => {
  it('discards an uncommitted route replacement when the writing process is killed', async () => {
    const databasePath = await withAuthority(async ({ apply, databasePath: path }) => {
      expect(await apply(replaceGlobal(null))).toMatchObject({ kind: 'replaced', revision: 1 });
      return path;
    });
    const child = spawn(
      process.execPath,
      [
        '--import',
        'tsx',
        new URL('./authority-route-crash-child.ts', import.meta.url).pathname,
        databasePath,
      ],
      {
        cwd: new URL('.', import.meta.url).pathname,
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    onTestFinished(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    });
    await waitForOutput(child, 'held');
    child.kill('SIGKILL');
    await new Promise<void>((resolve) => {
      child.once('exit', () => resolve());
    });
    const persisted = await readClosed(databasePath);
    expect(persisted.routes).toMatchObject([{ revision: 1, broken: false }]);
    expect(persisted.history).toMatchObject({
      kind: 'history',
      revisions: [{ revision: 1, mutation: 'replace' }],
    });
  });
});
