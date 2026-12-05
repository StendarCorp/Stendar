import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Cause, Effect, Exit } from 'effect';
import { afterEach, describe, expect, it, onTestFinished } from 'vitest';
import {
  AUDIT_PERSISTENCE_DEFINITIONS,
  appendAuditRecord,
  makeAuditPersistence,
} from '@stendar/control/audit/assembly';
import {
  APPROVAL_ROUTING_MANAGE,
  CONTROL_CHANGE_CATEGORIES,
  ROUTE_REMOVE_OPERATION,
  ROUTE_REPLACE_OPERATION,
  grantId,
  interpretRouteSelector,
  routeMutationMaterial,
  type RouteFallback,
  type RouteMutation,
  type RouteSelector,
} from '@stendar/control/authority';
import {
  AUTHORITY_PERSISTENCE_DEFINITIONS,
  commitInitialRoutingGrant,
  createAuthorityOwner,
  replaceRoute,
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
  type TransactionContext,
  type TrustedClockResource,
} from '@stendar/control/resources';
import {
  initializeFreshSqliteProductDatabase,
  openSqliteProductDatabase,
  type SqliteProductDatabaseResource,
} from '../../src/adapters/sqlite-product-database.js';
import { commitEnrolledPassphrase } from '../../../../control/tests/support/enrolled-passphrase.js';
import {
  expectOneWorkspaceCopyOfAuthorityRecord,
  readHumanWorkspaceAuditView,
  type HumanWorkspaceAuditView,
} from '../fixtures/redesign/audit-chain.js';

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

const removeGlobal = (expectedRevision: number): RouteMutation => ({
  operation: ROUTE_REMOVE_OPERATION,
  selector: { kind: 'global' },
  expectedRevision,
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
  it('binds global route material to the canonical mutation bytes', () => {
    const canonical =
      '{"expectedRevision":null,"fallbackDelayMilliseconds":null,"fallbackHumanId":null,"operation":"authority.route.replace","primaryHumanId":"human-1","selector":{"kind":"global"}}';
    const hash = createHash('sha256').update(canonical).digest();
    const material: Record<string, number> = {};
    for (let index = 0; index < 8; index += 1)
      material[`digest${index}`] = hash.readUInt32BE(index * 4);
    expect(routeMutationMaterial(replaceGlobal(null))).toEqual(material);
    expect(interpretRouteSelector({ kind: 'global', category: 'policy' })).toEqual({
      kind: 'supported',
      selectorKey: 'global',
      canonical: { kind: 'global' },
    });
  });

  it('returns the one initial routing grant and refuses a second grant', async () => {
    await withAuthority(async ({ owner, resource, execute }) => {
      expect(await Effect.runPromise(owner.readGrants(enrolledHuman))).toEqual([
        {
          id: initialGrant,
          humanId: enrolledHuman,
          permission: APPROVAL_ROUTING_MANAGE,
          scope: 'global',
          createdBy: { kind: 'initial_enrollment' },
          revokedAt: null,
        },
      ]);
      expect(await Effect.runPromise(owner.readGrants(humanId('human-2')))).toEqual([]);
      await expect(
        Effect.runPromise(
          resource.write((context) =>
            Effect.sync(() => {
              commitInitialRoutingGrant(context, {
                access: {
                  queryRows: (ctx, sql, parameters) =>
                    resource.readTransaction(ctx).queryRows(sql, parameters),
                  execute: (ctx, sql, parameters) =>
                    resource.writeTransaction(ctx).execute(sql, parameters),
                },
                grantId: grantId('grant-again'),
                humanId: enrolledHuman,
              });
            }),
          ),
        ),
      ).rejects.toThrow('initial routing grant already exists');
      expect(await Effect.runPromise(owner.readGrants(enrolledHuman))).toHaveLength(1);
      await execute(
        "UPDATE stendar_authority_grants SET revoked_at = '2026-09-24T00:00:00.000Z' WHERE id = 'grant-initial'",
      );
      expect(await Effect.runPromise(owner.readGrants(enrolledHuman))).toEqual([
        {
          id: initialGrant,
          humanId: enrolledHuman,
          permission: APPROVAL_ROUTING_MANAGE,
          scope: 'global',
          createdBy: { kind: 'initial_enrollment' },
          revokedAt: '2026-09-24T00:00:00.000Z',
        },
      ]);
    });
  });

  it('rejects an initial grant for a missing or inactive human', async () => {
    await withAuthority(
      async ({ resource, owner, execute }) => {
        const access = {
          queryRows: (context: TransactionContext, sql: string, parameters?: readonly unknown[]) =>
            resource.readTransaction(context).queryRows(sql, parameters),
          execute: (context: TransactionContext, sql: string, parameters?: readonly unknown[]) =>
            resource.writeTransaction(context).execute(sql, parameters),
        };
        await expect(
          Effect.runPromise(
            resource.write((context) =>
              Effect.sync(() => {
                commitInitialRoutingGrant(context, {
                  access,
                  grantId: grantId('grant-missing'),
                  humanId: humanId('human-2'),
                });
              }),
            ),
          ),
        ).rejects.toThrow('initial routing grant requires one active human');
        await execute(
          "UPDATE stendar_identity_humans SET authority_state = 'inactive' WHERE id = 'human-1'",
        );
        await execute('DELETE FROM stendar_authority_grants');
        await expect(
          Effect.runPromise(
            resource.write((context) =>
              Effect.sync(() => {
                commitInitialRoutingGrant(context, {
                  access,
                  grantId: grantId('grant-inactive'),
                  humanId: enrolledHuman,
                });
              }),
            ),
          ),
        ).rejects.toThrow('initial routing grant requires one active human');
        expect(await Effect.runPromise(owner.readGrants(enrolledHuman))).toEqual([]);
      },
      { grant: false },
    );
  });

  it('keeps one active global route after two replacements and ignores a stale revision', async () => {
    await withAuthority(async ({ apply, owner, auditCount }) => {
      expect(await apply(replaceGlobal(null))).toEqual({
        kind: 'replaced',
        selectorKey: 'global',
        revision: 1,
      });
      expect(await apply(replaceGlobal(1))).toEqual({
        kind: 'replaced',
        selectorKey: 'global',
        revision: 2,
      });
      expect(await apply(replaceGlobal(1))).toEqual({ kind: 'rejected', reason: 'stale-revision' });
      expect(await Effect.runPromise(owner.listRoutes())).toEqual([
        {
          selector: { kind: 'global' },
          selectorKey: 'global',
          revision: 2,
          primaryHumanId: enrolledHuman,
          fallback: { kind: 'none' },
          broken: false,
        },
      ]);
      const history = await Effect.runPromise(owner.readRouteHistory({ kind: 'global' }));
      expect(history).toMatchObject({
        kind: 'history',
        revisions: [
          { revision: 1, mutation: 'replace' },
          { revision: 2, mutation: 'replace' },
        ],
      });
      expect(await auditCount()).toBe(2);
    });
  });

  it('spends the challenge of a route change refused for a stale revision, so the same challenge cannot be presented again', async () => {
    await withAuthority(async ({ apply, prepare, owner, auditCount }) => {
      expect(await apply(replaceGlobal(null))).toMatchObject({ kind: 'replaced', revision: 1 });
      const stale = await prepare(replaceGlobal(null));

      expect(await Effect.runPromise(stale.run())).toEqual({
        kind: 'rejected',
        reason: 'stale-revision',
      });
      expect(await Effect.runPromise(stale.run())).toEqual({
        kind: 'challenge-refused',
        reason: 'consumed',
      });
      expect(await Effect.runPromise(owner.listRoutes())).toMatchObject([{ revision: 1 }]);
      expect(await auditCount()).toBe(1);
    });
  });

  it('spends the challenge of a route change whose mutation differs from the one the challenge signed', async () => {
    await withAuthority(async ({ apply, prepare, owner, auditCount }) => {
      expect(await apply(replaceGlobal(null))).toMatchObject({ kind: 'replaced', revision: 1 });
      const swapped = await prepare(replaceGlobal(null), replaceGlobal(1));

      expect(await Effect.runPromise(swapped.run())).toEqual({
        kind: 'challenge-refused',
        reason: 'material',
      });
      expect(await Effect.runPromise(swapped.run())).toEqual({
        kind: 'challenge-refused',
        reason: 'consumed',
      });
      expect(await Effect.runPromise(owner.listRoutes())).toMatchObject([{ revision: 1 }]);
      expect(await auditCount()).toBe(1);
    });
  });

  it('rejects an equal fallback, an unknown human, and any fallback while one human is registered', async () => {
    await withAuthority(async ({ apply, owner, execute }) => {
      expect(
        await apply(
          replaceGlobal(null, { kind: 'human', humanId: enrolledHuman, delayMilliseconds: 60_000 }),
        ),
      ).toEqual({ kind: 'rejected', reason: 'fallback-equals-primary' });
      expect(
        await apply(
          replaceGlobal(null, {
            kind: 'human',
            humanId: humanId('human-2'),
            delayMilliseconds: 60_000,
          }),
        ),
      ).toEqual({
        kind: 'rejected',
        reason: 'single-human-fallback',
      });
      expect(await apply(replaceGlobal(null, { kind: 'none' }, "human-1' OR '1'='1"))).toEqual({
        kind: 'rejected',
        reason: 'unknown-human',
      });
      expect(await apply(replaceGlobal(null, { kind: 'none' }, 'human-missing'))).toEqual({
        kind: 'rejected',
        reason: 'unknown-human',
      });
      await execute(
        "INSERT INTO stendar_identity_humans (id, display_name, authority_state, authority_epoch, created_at) VALUES ('human-2', 'Other', 'inactive', 1, '2026-09-23T00:00:00.000Z')",
      );
      expect(await apply(replaceGlobal(null, { kind: 'none' }, 'human-2'))).toEqual({
        kind: 'rejected',
        reason: 'inactive-human',
      });
      await execute(
        "UPDATE stendar_identity_humans SET authority_state = 'active' WHERE id = 'human-2'",
      );
      expect(
        await apply(
          replaceGlobal(null, { kind: 'human', humanId: humanId('human-9'), delayMilliseconds: 0 }),
        ),
      ).toEqual({ kind: 'rejected', reason: 'invalid-delay' });
      expect(
        await apply(
          replaceGlobal(null, {
            kind: 'human',
            humanId: humanId('human-2'),
            delayMilliseconds: 60_000,
          }),
        ),
      ).toMatchObject({ kind: 'replaced', revision: 1 });
      expect(await Effect.runPromise(owner.listRoutes())).toMatchObject([
        {
          fallback: { kind: 'human', humanId: 'human-2', delayMilliseconds: 60_000 },
          broken: false,
        },
      ]);
    });
  });

  it('flags a stored route broken after its fallback becomes inactive', async () => {
    await withAuthority(async ({ apply, owner, execute }) => {
      await execute(
        "INSERT INTO stendar_identity_humans (id, display_name, authority_state, authority_epoch, created_at) VALUES ('human-2', 'Other', 'active', 1, '2026-09-23T00:00:00.000Z')",
      );
      expect(
        await apply(
          replaceGlobal(null, {
            kind: 'human',
            humanId: humanId('human-2'),
            delayMilliseconds: 60_000,
          }),
        ),
      ).toMatchObject({ kind: 'replaced', revision: 1 });
      await execute(
        "UPDATE stendar_identity_humans SET authority_state = 'inactive' WHERE id = 'human-2'",
      );
      expect(await Effect.runPromise(owner.listRoutes())).toMatchObject([
        {
          revision: 1,
          fallback: { kind: 'human', humanId: 'human-2', delayMilliseconds: 60_000 },
          broken: true,
        },
      ]);
      expect(await Effect.runPromise(owner.readRouteHistory({ kind: 'global' }))).toMatchObject({
        kind: 'history',
        revisions: [{ revision: 1, mutation: 'replace' }],
      });
    });
  });

  it('flags a stored route broken after its primary becomes inactive', async () => {
    await withAuthority(async ({ apply, owner, execute }) => {
      expect(await apply(replaceGlobal(null))).toMatchObject({ kind: 'replaced', revision: 1 });
      await execute(
        "UPDATE stendar_identity_humans SET authority_state = 'inactive' WHERE id = 'human-1'",
      );
      expect(await Effect.runPromise(owner.listRoutes())).toEqual([
        {
          selector: { kind: 'global' },
          selectorKey: 'global',
          revision: 1,
          primaryHumanId: enrolledHuman,
          fallback: { kind: 'none' },
          broken: true,
        },
      ]);
      const history = await Effect.runPromise(owner.readRouteHistory({ kind: 'global' }));
      expect(history).toMatchObject({
        kind: 'history',
        revisions: [{ revision: 1, mutation: 'replace', primaryHumanId: enrolledHuman }],
      });
    });
  });

  it('rejects every selector outside global and control-change category without writing', async () => {
    await withAuthority(async ({ apply, owner }) => {
      expect(await apply(replaceGlobal(null))).toMatchObject({ kind: 'replaced', revision: 1 });
      const selectors: readonly RouteSelector[] = [
        { kind: 'account', accountId: 'account-1' },
        { kind: 'connector', connectorInstallationId: 'connector-1' },
        { kind: 'effect_type', effectType: 'transfer' },
        { kind: 'workspace', workspaceId: 'default' },
      ];
      for (const selector of selectors) {
        expect(
          await apply({
            operation: ROUTE_REPLACE_OPERATION,
            selector,
            expectedRevision: null,
            primaryHumanId: 'human-1',
            fallback: { kind: 'none' },
          }),
        ).toEqual({ kind: 'unsupported-selector', selectorKind: selector.kind });
      }
      expect(
        await apply({
          operation: ROUTE_REPLACE_OPERATION,
          selector: { kind: 'control_change_category', category: 'wallet' as 'policy' },
          expectedRevision: null,
          primaryHumanId: 'human-1',
          fallback: { kind: 'none' },
        }),
      ).toEqual({ kind: 'invalid-selector' });
      expect(await Effect.runPromise(owner.listRoutes())).toMatchObject([
        { selectorKey: 'global', revision: 1 },
      ]);
      for (const category of CONTROL_CHANGE_CATEGORIES) {
        expect(
          await apply({
            operation: ROUTE_REPLACE_OPERATION,
            selector: { kind: 'control_change_category', category },
            expectedRevision: null,
            primaryHumanId: 'human-1',
            fallback: { kind: 'none' },
          }),
        ).toEqual({
          kind: 'replaced',
          selectorKey: `control_change_category:${category}`,
          revision: 1,
        });
      }
      expect(await Effect.runPromise(owner.listRoutes())).toHaveLength(6);
    });
  });

  it('preserves every revision after replacement and removal', async () => {
    await withAuthority(async ({ apply, owner }) => {
      expect(await apply(replaceGlobal(null))).toMatchObject({ revision: 1 });
      expect(await apply(replaceGlobal(1))).toMatchObject({ revision: 2 });
      expect(await apply(removeGlobal(2))).toEqual({
        kind: 'removed',
        selectorKey: 'global',
        revision: 3,
      });
      expect(await apply(removeGlobal(3))).toEqual({ kind: 'rejected', reason: 'stale-revision' });
      expect(await apply(replaceGlobal(null))).toMatchObject({ revision: 4 });
      expect(await Effect.runPromise(owner.listRoutes())).toMatchObject([{ revision: 4 }]);
      const history = await Effect.runPromise(owner.readRouteHistory({ kind: 'global' }));
      expect(history).toMatchObject({
        kind: 'history',
        revisions: [
          { revision: 1, mutation: 'replace' },
          { revision: 2, mutation: 'replace' },
          { revision: 3, mutation: 'remove', primaryHumanId: null, fallback: { kind: 'none' } },
          { revision: 4, mutation: 'replace' },
        ],
      });
    });
  });

  it('lets the default workspace human read and export a workspace copy of each route replace and remove record that names its authority record', async () => {
    await withAuthority(async ({ apply, auditView }) => {
      expect(await apply(replaceGlobal(null))).toMatchObject({ kind: 'replaced', revision: 1 });
      expect(await apply(removeGlobal(1))).toMatchObject({ kind: 'removed', revision: 2 });
      const view = await auditView('default');

      for (const [eventType, revision] of [
        ['authority.route.replace', 1],
        ['authority.route.remove', 2],
      ] as const) {
        expectOneWorkspaceCopyOfAuthorityRecord(view, {
          workspaceId: 'default',
          eventType,
          evidence: { revision },
          authorityEvidenceKeys: [
            'selectorKey',
            'revision',
            'actorHumanId',
            'challengeId',
            'stendarAttribution',
          ],
        });
      }
    });
  });

  it('rolls back a route replacement and its authority record when the workspace copy cannot be appended', async () => {
    await withAuthority(async ({ apply, owner, auditCount, execute }) => {
      await execute(
        "CREATE TRIGGER fail_workspace_audit_insert BEFORE INSERT ON stendar_audit_records WHEN NEW.scope = 'default' BEGIN SELECT RAISE(ABORT, 'injected workspace audit fault'); END",
      );
      await expect(apply(replaceGlobal(null))).rejects.toMatchObject({
        _tag: 'StorageTransactionError',
      });
      expect(await Effect.runPromise(owner.listRoutes())).toEqual([]);
      expect(await auditCount()).toBe(0);
    });
  });

  it('refuses a route change without the consumed challenge or the routing grant', async () => {
    await withAuthority(
      async ({ apply, sessions, resource, owner }) => {
        const access = {
          queryRows: (context: TransactionContext, sql: string, parameters?: readonly unknown[]) =>
            resource.readTransaction(context).queryRows(sql, parameters),
          execute: (context: TransactionContext, sql: string, parameters?: readonly unknown[]) =>
            resource.writeTransaction(context).execute(sql, parameters),
        };
        const unauthenticated = await Effect.runPromise(
          Effect.exit(
            sessions.resource.write((context) =>
              Effect.sync(() => {
                replaceRoute(context, {
                  access,
                  mutation: {
                    operation: ROUTE_REPLACE_OPERATION,
                    selector: { kind: 'global' },
                    expectedRevision: null,
                    primaryHumanId: 'human-1',
                    fallback: { kind: 'none' },
                  },
                  challenge: {
                    challengeId: 'hch_00000000000000000000000000000000',
                    humanId: enrolledHuman,
                    operation: ROUTE_REPLACE_OPERATION,
                    materialVersions: { digest0: 0 },
                  },
                });
              }),
            ),
          ),
        );
        expect(Exit.isFailure(unauthenticated)).toBe(true);
        if (Exit.isFailure(unauthenticated)) {
          expect(Cause.squash(unauthenticated.cause)).toMatchObject({
            rejection: { reason: 'authentication-required' },
          });
        }
        expect(await apply(replaceGlobal(null))).toEqual({
          kind: 'rejected',
          reason: 'missing-grant',
        });
        expect(await Effect.runPromise(owner.listRoutes())).toEqual([]);
      },
      { grant: false },
    );
  });

  it('rolls back a route write when audit append fails and rejects a challenge bound to another mutation', async () => {
    await withAuthority(
      async ({ apply, sessions, resource, owner, auditCount, session, privateKey, prepare }) => {
        expect(await apply(replaceGlobal(null))).toMatchObject({ kind: 'replaced', revision: 1 });
        expect(await auditCount()).toBe(1);
        const material = routeMutationMaterial(replaceGlobal(null));
        if (material === null || typeof material !== 'object' || !('digest0' in material)) {
          throw new Error('expected route material');
        }
        const payload = canonicalJsonBytes({
          materialVersions: material,
          operation: ROUTE_REPLACE_OPERATION,
        });
        const proof = proofFor({
          privateKey,
          session,
          payload,
          requestId: 'route-mismatch',
        });
        const challenge = await Effect.runPromise(
          sessions.beginChallenge({
            proof,
            payload,
            operation: ROUTE_REPLACE_OPERATION,
            materialVersions: material,
          }),
        );
        if (challenge.kind !== 'challenge')
          throw new Error(`expected decision challenge ${JSON.stringify(challenge)}`);
        const signature = signBytes(
          decisionChallengeSigningBytes({
            challengeId: challenge.challengeId,
            challenge: challenge.challenge,
            operation: ROUTE_REPLACE_OPERATION,
            materialVersions: material,
            humanId: session.humanId,
            admissionEpoch: session.admissionEpoch,
            runtimeInstanceId: session.runtimeInstanceId,
          }),
          privateKey,
        );
        const access = {
          queryRows: (context: TransactionContext, sql: string, parameters?: readonly unknown[]) =>
            resource.readTransaction(context).queryRows(sql, parameters),
          execute: (context: TransactionContext, sql: string, parameters?: readonly unknown[]) =>
            resource.writeTransaction(context).execute(sql, parameters),
        };
        const persistence = makeAuditPersistence({ resource, access });
        expect(
          await Effect.runPromise(
            runRouteChange({
              routeTransaction: sessions.resource,
              access,
              mutation: replaceGlobal(1),
              challenge: {
                challengeId: challenge.challengeId,
                humanId: session.humanId,
                operation: ROUTE_REPLACE_OPERATION,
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
              recordedAt,
            }),
          ),
        ).toEqual({ kind: 'rejected', reason: 'challenge-mismatch' });
        const failedChange = await prepare(replaceGlobal(1));
        await expect(Effect.runPromise(failedChange.run('fail'))).rejects.toThrow('audit failed');
        expect(await Effect.runPromise(owner.listRoutes())).toMatchObject([{ revision: 1 }]);
        expect(await auditCount()).toBe(1);
        expect(await Effect.runPromise(failedChange.run('commit'))).toMatchObject({
          kind: 'replaced',
          revision: 2,
        });
      },
    );
  });

  it('commits one overlapping replacement and keeps the grant and route after the connection closes', async () => {
    const databasePath = await withAuthority(async ({ apply, owner, databasePath: path }) => {
      const [first, second] = await Promise.all([
        apply(replaceGlobal(null)),
        apply(replaceGlobal(null)),
      ]);
      expect([first, second].filter((result) => result.kind === 'replaced')).toHaveLength(1);
      expect(
        [first, second].filter(
          (result) => result.kind === 'rejected' && result.reason === 'stale-revision',
        ),
      ).toHaveLength(1);
      expect(await Effect.runPromise(owner.listRoutes())).toMatchObject([
        { revision: 1, broken: false },
      ]);
      return path;
    });
    const persisted = await readClosed(databasePath);
    expect(persisted.grants).toMatchObject([
      { id: 'grant-initial', permission: APPROVAL_ROUTING_MANAGE, revokedAt: null },
    ]);
    expect(persisted.routes).toMatchObject([{ revision: 1, broken: false }]);
    expect(persisted.history).toMatchObject({ kind: 'history', revisions: [{ revision: 1 }] });
  });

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
