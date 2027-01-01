import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Deferred, Effect, Fiber } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { encodePassphrase, humanId } from '@stendar/control/identity';
import {
  IDENTITY_PERSISTENCE_DEFINITIONS,
  createIdentityOwner,
  commitEnrollmentHuman,
  recoverAuthenticator,
  type IdentityPersistenceAccess,
} from '@stendar/control/identity/assembly';
import {
  acquireAuthenticationAdmissionController,
  createAuthenticationThrottle,
  type AuthenticationAdmissionController,
} from '@stendar/control/identity/throttle/assembly';
import {
  monotonicEpoch,
  PASSPHRASE_SCRYPT_PROFILE_ID,
  PASSPHRASE_SCRYPT_LEGACY_PROFILE_ID,
  passphraseDerivationProfiles,
  type PassphraseDerivationResource,
  type TransactionContext,
  type TrustedClockResource,
} from '@stendar/control/resources';
import { createNodePassphraseDerivationResource } from '../../src/adapters/passphrase-derivation.js';
import {
  initializeFreshSqliteProductDatabase,
  openSqliteProductDatabase,
  type SqliteProductDatabaseResource,
} from '../../src/adapters/sqlite-product-database.js';
import { commitEnrolledPassphrase } from '../../../../control/tests/support/enrolled-passphrase.js';
import { columnsOf } from '../../../../control/tests/support/stored-columns.js';

const directories: string[] = [];
const withIdentity = async <A>(
  run: (input: {
    resource: SqliteProductDatabaseResource;
    databasePath: string;
    owner: ReturnType<typeof createIdentityOwner>;
    derivationCalls: () => number;
    clock: TrustedClockResource;
    admission: AuthenticationAdmissionController;
    setClock: (milliseconds: number, status?: 'trusted' | 'clock_uncertain' | 'missing') => void;
    enroll: (secret: string) => Promise<void>;
    access: IdentityPersistenceAccess;
  }) => Promise<A>,
  derivationResult?: 'resource-unavailable' | 'resource-unavailable-on-verification' | 'native',
): Promise<A> => {
  const directory = mkdtempSync(join(tmpdir(), 'stendar-identity-'));
  directories.push(directory);
  const databasePath = join(directory, 'product.sqlite');
  let calls = 0;
  let wallClockMilliseconds = Date.UTC(2026, 8, 22);
  let clockStatus: 'trusted' | 'clock_uncertain' | 'missing' = 'trusted';
  const clock: TrustedClockResource = {
    monotonicEpoch: () => Effect.succeed(monotonicEpoch('identity-test-epoch')),
    monotonicNow: () => Effect.succeed(wallClockMilliseconds),
    wallClockNow: () => Effect.succeed(wallClockMilliseconds),
    withCheckpoint(observe) {
      return observe(() => this.readCheckpoint());
    },
    readCheckpoint: () =>
      clockStatus === 'missing'
        ? Effect.succeed(null)
        : Effect.succeed({
            wallClockMilliseconds,
            monotonicMilliseconds: wallClockMilliseconds,
            monotonicEpoch: monotonicEpoch('identity-test-epoch'),
            status: clockStatus,
            lastTrustedWallClockMilliseconds: wallClockMilliseconds,
          }),
  };
  const derivation: PassphraseDerivationResource = {
    derive: ({ normalizedSecret, salt }) => {
      calls += 1;
      return Effect.succeed(
        derivationResult === 'resource-unavailable' ||
          (derivationResult === 'resource-unavailable-on-verification' && calls > 1)
          ? {
              kind: 'resource-unavailable' as const,
              resource: 'passphrase-derivation' as const,
              cause: new Error('native allocation failed'),
            }
          : {
              kind: 'derived' as const,
              verifier: new Uint8Array(
                createHash('sha256').update(normalizedSecret).update(salt).digest(),
              ),
            },
      );
    },
  };
  await Effect.runPromise(
    initializeFreshSqliteProductDatabase({ databasePath, busyTimeoutMs: 250 }),
  );
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const resource = yield* openSqliteProductDatabase({ databasePath, busyTimeoutMs: 250 });
        if (resource.kind !== 'healthy') throw new Error('expected healthy database');
        const admission = yield* acquireAuthenticationAdmissionController();
        yield* resource.write((context) =>
          Effect.sync(() => {
            for (const definition of IDENTITY_PERSISTENCE_DEFINITIONS) {
              resource.writeTransaction(context).execute(definition.createStatement);
            }
            commitEnrollmentHuman(context, {
              access: {
                queryRows: (ctx, sql, parameters) =>
                  resource.writeTransaction(ctx).queryRows(sql, parameters),
                execute: (ctx, sql, parameters) =>
                  resource.writeTransaction(ctx).execute(sql, parameters),
              },
              human: {
                id: humanId('human-1'),
                displayName: 'Avery',
                createdAt: '2026-09-22T00:00:00.000Z',
              },
            });
          }),
        );
        const access = {
          queryRows: (ctx: TransactionContext, sql: string, parameters?: readonly unknown[]) =>
            resource.readTransaction(ctx).queryRows(sql, parameters),
          execute: (ctx: TransactionContext, sql: string, parameters?: readonly unknown[]) =>
            resource.writeTransaction(ctx).execute(sql, parameters),
        };
        const ownerDerivation =
          derivationResult === 'native' ? createNodePassphraseDerivationResource() : derivation;
        const owner = createIdentityOwner({
          resource,
          access,
          derivation: ownerDerivation,
          clock,
          admission,
        });
        return yield* Effect.promise(() =>
          run({
            resource,
            databasePath,
            owner,
            derivationCalls: () => calls,
            clock,
            admission,
            setClock: (milliseconds, status = 'trusted') => {
              wallClockMilliseconds = milliseconds;
              clockStatus = status;
            },
            access,
            enroll: (secret) =>
              Effect.runPromise(
                commitEnrolledPassphrase({
                  resource,
                  access,
                  derivation: ownerDerivation,
                  humanId: humanId('human-1'),
                  secret,
                }),
              ),
          }),
        );
      }),
    ),
  );
};

afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

describe('identity passphrase contract', () => {
  it('creates exactly one first active human in one open default workspace with one member', async () => {
    await withIdentity(async ({ resource, owner }) => {
      expect(await Effect.runPromise(owner.readFirstHuman())).toEqual({
        id: 'human-1',
        displayName: 'Avery',
        authorityState: 'active',
        authorityEpoch: 1,
        createdAt: '2026-09-22T00:00:00.000Z',
        workspace: { id: 'default', state: 'open', memberIds: ['human-1'] },
      });
      await expect(
        Effect.runPromise(
          resource.write((context) =>
            Effect.sync(() =>
              commitEnrollmentHuman(context, {
                access: {
                  queryRows: (ctx, sql, params) =>
                    resource.writeTransaction(ctx).queryRows(sql, params),
                  execute: (ctx, sql, params) =>
                    resource.writeTransaction(ctx).execute(sql, params),
                },
                human: {
                  id: humanId('human-2'),
                  displayName: 'Other',
                  createdAt: '2026-09-22T00:00:00.000Z',
                },
              }),
            ),
          ),
        ),
      ).rejects.toThrow('first human or workspace already exists');
      expect((await Effect.runPromise(owner.readFirstHuman()))?.workspace.memberIds).toEqual([
        'human-1',
      ]);
    });
  });

  it('normalizes NFKC without trimming or folding, and rejects empty, NUL and overlong UTF-8', () => {
    expect(encodePassphrase(' A① ')).toEqual({
      kind: 'encoded',
      bytes: new TextEncoder().encode(' A1 '),
      normalizedSecret: ' A1 ',
    });
    expect(encodePassphrase('')).toEqual({ kind: 'invalid-secret', reason: 'empty' });
    expect(encodePassphrase(12)).toEqual({ kind: 'invalid-secret', reason: 'invalid-type' });
    expect(encodePassphrase('ab\u0000cd')).toEqual({ kind: 'invalid-secret', reason: 'nul' });
    expect(encodePassphrase('é'.repeat(513))).toEqual({
      kind: 'invalid-secret',
      reason: 'too-long',
    });
    expect(encodePassphrase('a'.repeat(1024)).kind).toBe('encoded');
  });

  it('zeroes the UTF-8 bytes it encoded before it refuses a passphrase over 1024 bytes', () => {
    const secret = randomBytes(600).toString('hex');
    const encode = vi.spyOn(TextEncoder.prototype, 'encode');
    try {
      expect(encodePassphrase(secret)).toEqual({ kind: 'invalid-secret', reason: 'too-long' });
      const encoded = encode.mock.results.map((result) => result.value as Uint8Array);
      expect(encoded.map((bytes) => bytes.byteLength)).toContain(1200);
      expect(encoded.every((bytes) => bytes.every((byte) => byte === 0))).toBe(true);
    } finally {
      encode.mockRestore();
    }
  });

  it('rejects a string with an unpaired surrogate as invalid-unicode instead of encoding U+FFFD', () => {
    for (const secret of ['\uD800abc', 'abc\uDC00', 'ab\uDE00\uD83Dcd']) {
      expect(encodePassphrase(secret)).toEqual({
        kind: 'invalid-secret',
        reason: 'invalid-unicode',
      });
    }
  });

  it('encodes a surrogate pair and a literal U+FFFD to their UTF-8 bytes', () => {
    expect(encodePassphrase('a😀')).toEqual({
      kind: 'encoded',
      bytes: Uint8Array.from([0x61, 0xf0, 0x9f, 0x98, 0x80]),
      normalizedSecret: 'a😀',
    });
    expect(encodePassphrase('a�')).toEqual({
      kind: 'encoded',
      bytes: Uint8Array.from([0x61, 0xef, 0xbf, 0xbd]),
      normalizedSecret: 'a�',
    });
  });

  it.each([
    ['15-character ASCII secret', 'abcdefghijklmno', 'abcdefghijklmno'],
    [
      'secret with spaces',
      '  a long passphrase with spaces  ',
      '  a long passphrase with spaces  ',
    ],
    ['NFKC-compatible Unicode secret', 'Ｈello secure world', 'Hello secure world'],
    ['1024-byte secret', 'x'.repeat(1024), 'x'.repeat(1024)],
  ])('enrolls and verifies a %s', async (_description, secret, verifiedSecret) => {
    await withIdentity(async ({ owner, enroll }) => {
      await enroll(secret);
      expect(
        await Effect.runPromise(
          owner.verifyPassphrase({
            humanId: humanId('human-1'),
            secret: verifiedSecret,
          }),
        ),
      ).toEqual({ kind: 'verified', humanId: humanId('human-1') });
    });
  });

  it('rejects a profile ID absent from the declared kernel profiles before derivation', async () => {
    await withIdentity(async ({ owner, resource, derivationCalls, enroll }) => {
      await enroll('abcdefghijklmno');
      await Effect.runPromise(
        resource.write((context) =>
          Effect.sync(() =>
            resource
              .writeTransaction(context)
              .execute(
                "UPDATE stendar_identity_passphrase_authenticators SET profile_id = 'unexpected'",
              ),
          ),
        ),
      );
      const before = derivationCalls();
      expect(
        await Effect.runPromise(
          owner.verifyPassphrase({ humanId: humanId('human-1'), secret: 'abcdefghijklmno' }),
        ),
      ).toEqual({ kind: 'invalid-record', reason: 'unknown-profile' });
      expect(derivationCalls()).toBe(before);
    });
  });

  it.each([
    [
      '15-byte salt',
      "UPDATE stendar_identity_passphrase_authenticators SET salt = x'000000000000000000000000000000'",
      'invalid-salt',
    ],
    [
      '31-byte verifier',
      "UPDATE stendar_identity_passphrase_authenticators SET verifier = x'00000000000000000000000000000000000000000000000000000000000000'",
      'invalid-verifier',
    ],
  ] as const)('rejects a %s before derivation', async (_description, sql, reason) => {
    await withIdentity(async ({ owner, resource, derivationCalls, enroll }) => {
      await enroll('abcdefghijklmno');
      await Effect.runPromise(
        resource.write((context) =>
          Effect.sync(() => resource.writeTransaction(context).execute(sql)),
        ),
      );
      const before = derivationCalls();
      expect(
        await Effect.runPromise(
          owner.verifyPassphrase({ humanId: humanId('human-1'), secret: 'abcdefghijklmno' }),
        ),
      ).toEqual({ kind: 'invalid-record', reason });
      expect(derivationCalls()).toBe(before);
    });
  });

  it('fails authentication when a revocation commits before the version recheck', async () => {
    await withIdentity(async ({ resource, clock, admission, enroll }) => {
      await enroll('abcdefghijklmno');
      const instrumentedOwner = createIdentityOwner({
        resource,
        clock,
        admission,
        derivation: {
          derive: ({ normalizedSecret, salt }) =>
            Effect.gen(function* () {
              yield* Effect.orDie(
                resource.write((context) =>
                  Effect.sync(() =>
                    resource
                      .writeTransaction(context)
                      .execute(
                        'UPDATE stendar_identity_passphrase_authenticators SET revocation_version = revocation_version + 1',
                      ),
                  ),
                ),
              );
              return {
                kind: 'derived' as const,
                verifier: new Uint8Array(
                  createHash('sha256').update(normalizedSecret).update(salt).digest(),
                ),
              };
            }),
        },
        access: {
          queryRows: (context, sql, parameters) =>
            resource.readTransaction(context).queryRows(sql, parameters),
          execute: (context, sql, parameters) =>
            resource.writeTransaction(context).execute(sql, parameters),
        },
      });
      expect(
        await Effect.runPromise(
          instrumentedOwner.verifyPassphrase({
            humanId: humanId('human-1'),
            secret: 'abcdefghijklmno',
          }),
        ),
      ).toEqual({ kind: 'credential-stale' });
    });
  });

  it('upgrades a declared older profile only after verifying its secret against the current version', async () => {
    await withIdentity(async ({ owner, resource, clock, admission, enroll }) => {
      await enroll('abcdefghijklmno');
      await Effect.runPromise(
        resource.write((context) =>
          Effect.sync(() =>
            resource
              .writeTransaction(context)
              .execute('UPDATE stendar_identity_passphrase_authenticators SET profile_id = ?', [
                PASSPHRASE_SCRYPT_LEGACY_PROFILE_ID,
              ]),
          ),
        ),
      );
      const instrumented = createIdentityOwner({
        resource,
        clock,
        admission,
        access: {
          queryRows: (context, sql, parameters) =>
            resource.readTransaction(context).queryRows(sql, parameters),
          execute: (context, sql, parameters) =>
            resource.writeTransaction(context).execute(sql, parameters),
        },
        derivation: {
          derive: ({ normalizedSecret, salt }) =>
            Effect.succeed({
              kind: 'derived',
              verifier: new Uint8Array(
                createHash('sha256').update(normalizedSecret).update(salt).digest(),
              ),
            }),
        },
        profiles: new Map([
          [
            PASSPHRASE_SCRYPT_LEGACY_PROFILE_ID,
            passphraseDerivationProfiles.get(PASSPHRASE_SCRYPT_LEGACY_PROFILE_ID)!,
          ],
          [
            PASSPHRASE_SCRYPT_PROFILE_ID,
            passphraseDerivationProfiles.get(PASSPHRASE_SCRYPT_PROFILE_ID)!,
          ],
        ]),
      });
      expect(
        await Effect.runPromise(
          instrumented.verifyPassphrase({ humanId: humanId('human-1'), secret: 'abcdefghijklmno' }),
        ),
      ).toEqual({ kind: 'verified', humanId: humanId('human-1') });
      expect(
        await Effect.runPromise(
          owner.verifyPassphrase({ humanId: humanId('human-1'), secret: 'abcdefghijklmno' }),
        ),
      ).toEqual({ kind: 'verified', humanId: humanId('human-1') });
    });
  });

  it('returns credential-stale when verifying the correct secret after the enrolled human is deactivated', async () => {
    await withIdentity(async ({ owner, resource, enroll }) => {
      await enroll('abcdefghijklmno');
      await Effect.runPromise(
        resource.write((context) =>
          Effect.sync(() =>
            resource
              .writeTransaction(context)
              .execute("UPDATE stendar_identity_humans SET authority_state = 'inactive'"),
          ),
        ),
      );
      expect(
        await Effect.runPromise(
          owner.verifyPassphrase({
            humanId: humanId('human-1'),
            secret: 'abcdefghijklmno',
          }),
        ),
      ).toEqual({ kind: 'credential-stale' });
    });
  });

  it('makes stale authenticator recovery fail the storage transaction', async () => {
    await withIdentity(async ({ owner, resource, enroll }) => {
      await enroll('abcdefghijklmno');
      await expect(
        Effect.runPromise(
          resource.write((context) =>
            Effect.sync(() =>
              recoverAuthenticator(context, {
                access: {
                  execute: (transactionContext, sql, parameters) =>
                    resource.writeTransaction(transactionContext).execute(sql, parameters),
                  queryRows: (transactionContext, sql, parameters) =>
                    resource.writeTransaction(transactionContext).queryRows(sql, parameters),
                },
                expectedCredentialVersion: 2,
                expectedRevocationVersion: 0,
                humanId: humanId('human-1'),
                profileId: PASSPHRASE_SCRYPT_PROFILE_ID,
                salt: new Uint8Array(16),
                verifier: new Uint8Array(32),
              }),
            ),
          ),
        ),
      ).rejects.toThrow('authenticator recovery versions are stale');
      expect(
        await Effect.runPromise(
          owner.verifyPassphrase({
            humanId: humanId('human-1'),
            secret: 'abcdefghijklmno',
          }),
        ),
      ).toEqual({ kind: 'verified', humanId: humanId('human-1') });
    });
  });

  it('enrolls and verifies with the native scrypt derivation resource over SQLite', async () => {
    await withIdentity(async ({ owner, enroll }) => {
      await enroll('a passphrase of sufficient length');
      expect(
        await Effect.runPromise(
          owner.verifyPassphrase({
            humanId: humanId('human-1'),
            secret: 'a passphrase of sufficient length',
          }),
        ),
      ).toEqual({ kind: 'verified', humanId: humanId('human-1') });
    }, 'native');
  }, 20_000);

  it('rejects malformed secrets on verification before invoking the derivation resource', async () => {
    await withIdentity(async ({ owner, derivationCalls, enroll }) => {
      await enroll('abcdefghijklmno');
      const before = derivationCalls();
      expect(
        await Effect.runPromise(
          owner.verifyPassphrase({ humanId: humanId('human-1'), secret: 'z'.repeat(1025) }),
        ),
      ).toEqual({ kind: 'invalid-secret', reason: 'too-long' });
      expect(
        await Effect.runPromise(
          owner.verifyPassphrase({ humanId: humanId('human-1'), secret: 'abc\u0000def' }),
        ),
      ).toEqual({ kind: 'invalid-secret', reason: 'nul' });
      expect(
        await Effect.runPromise(
          owner.verifyPassphrase({ humanId: humanId('human-1'), secret: '\uD800abcdefghijklmno' }),
        ),
      ).toEqual({ kind: 'invalid-secret', reason: 'invalid-unicode' });
      expect(derivationCalls()).toBe(before);
    });
  });

  it('reports verification derivation resource failure rather than a wrong secret', async () => {
    await withIdentity(async ({ owner, enroll }) => {
      await enroll('abcdefghijklmno');
      for (let attempt = 0; attempt < 4; attempt += 1) {
        expect(
          await Effect.runPromise(
            owner.verifyPassphrase({
              humanId: humanId('human-1'),
              secret: 'abcdefghijklmno',
            }),
          ),
        ).toEqual({ kind: 'dependency-failure' });
      }
    }, 'resource-unavailable-on-verification');
  });

  it('returns wrong-secret when the derived verifier does not match the enrolled one', async () => {
    await withIdentity(async ({ owner, enroll }) => {
      await enroll('abcdefghijklmno');
      expect(
        await Effect.runPromise(
          owner.verifyPassphrase({ humanId: humanId('human-1'), secret: 'abcdefghijklmnp' }),
        ),
      ).toEqual({ kind: 'wrong-secret' });
    });
  });

  it('rejects the fourth attempt during cooldown after exactly three wrong-secret derivations', async () => {
    await withIdentity(async ({ owner, derivationCalls, enroll }) => {
      const authorityBefore = await Effect.runPromise(owner.readFirstHuman());
      await enroll('abcdefghijklmno');
      const enrolledCalls = derivationCalls();
      for (let attempt = 0; attempt < 3; attempt += 1) {
        expect(
          await Effect.runPromise(
            owner.verifyPassphrase({
              humanId: humanId('human-1'),
              secret: 'wrong secret value',
            }),
          ),
        ).toEqual({ kind: 'wrong-secret' });
      }
      expect(
        await Effect.runPromise(
          owner.verifyPassphrase({
            humanId: humanId('human-1'),
            secret: 'abcdefghijklmno',
          }),
        ),
      ).toEqual({
        kind: 'cooldown',
        notBefore: Date.UTC(2026, 8, 22) + 1_000,
      });
      expect(derivationCalls() - enrolledCalls).toBe(3);
      expect(await Effect.runPromise(owner.readFirstHuman())).toEqual(authorityBefore);
    });
  });

  it('keeps cooldown state unchanged across rejected traffic and a restart over the same database', async () => {
    await withIdentity(
      async ({ owner, derivationCalls, resource, clock, admission, setClock, enroll }) => {
        await enroll('abcdefghijklmno');
        for (let attempt = 0; attempt < 3; attempt += 1) {
          await Effect.runPromise(
            owner.verifyPassphrase({
              humanId: humanId('human-1'),
              secret: 'wrong secret value',
            }),
          );
        }
        const notBefore = Date.UTC(2026, 8, 22) + 1_000;
        for (let attempt = 0; attempt < 10; attempt += 1) {
          expect(
            await Effect.runPromise(
              owner.verifyPassphrase({
                humanId: humanId('human-1'),
                secret: 'abcdefghijklmno',
              }),
            ),
          ).toEqual({ kind: 'cooldown', notBefore });
        }
        const callsBeforeRestart = derivationCalls();
        setClock(Date.UTC(2026, 8, 22) - 3_600_000, 'clock_uncertain');
        const restarted = createIdentityOwner({
          resource,
          clock,
          admission,
          derivation: {
            derive: () => {
              throw new Error('cooldown must reject before derivation');
            },
          },
          access: {
            queryRows: (context, sql, parameters) =>
              resource.readTransaction(context).queryRows(sql, parameters),
            execute: (context, sql, parameters) =>
              resource.writeTransaction(context).execute(sql, parameters),
          },
        });
        expect(
          await Effect.runPromise(
            restarted.verifyPassphrase({
              humanId: humanId('human-1'),
              secret: 'abcdefghijklmno',
            }),
          ),
        ).toEqual({ kind: 'cooldown', notBefore });
        expect(derivationCalls()).toBe(callsBeforeRestart);
      },
    );
  });

  it('keeps cooldown when wall time advances without a trusted-clock checkpoint', async () => {
    await withIdentity(async ({ owner, derivationCalls, setClock, enroll }) => {
      await enroll('abcdefghijklmno');
      for (let attempt = 0; attempt < 3; attempt += 1) {
        expect(
          await Effect.runPromise(
            owner.verifyPassphrase({
              humanId: humanId('human-1'),
              secret: 'wrong secret value',
            }),
          ),
        ).toEqual({ kind: 'wrong-secret' });
      }
      const notBefore = Date.UTC(2026, 8, 22) + 1_000;
      const callsDuringCooldown = derivationCalls();
      setClock(Date.UTC(2026, 8, 22) + 3_600_000, 'missing');
      expect(
        await Effect.runPromise(
          owner.verifyPassphrase({
            humanId: humanId('human-1'),
            secret: 'abcdefghijklmno',
          }),
        ),
      ).toEqual({ kind: 'cooldown', notBefore });
      expect(derivationCalls()).toBe(callsDuringCooldown);
    });
  });

  it('doubles delays after admitted failures and caps the cooldown at fifteen minutes', async () => {
    await withIdentity(async ({ owner, setClock, enroll }) => {
      await enroll('abcdefghijklmno');
      let now = Date.UTC(2026, 8, 22);
      for (let failure = 1; failure <= 13; failure += 1) {
        setClock(now);
        expect(
          await Effect.runPromise(
            owner.verifyPassphrase({
              humanId: humanId('human-1'),
              secret: 'wrong secret value',
            }),
          ),
        ).toEqual({ kind: 'wrong-secret' });
        if (failure >= 3) {
          const delay = Math.min(1_000 * 2 ** (failure - 3), 15 * 60_000);
          expect(
            await Effect.runPromise(
              owner.verifyPassphrase({
                humanId: humanId('human-1'),
                secret: 'abcdefghijklmno',
              }),
            ),
          ).toEqual({ kind: 'cooldown', notBefore: now + delay });
          now += delay;
        }
      }
    });
  });

  it('starts a fresh one-second cooldown after success resets prior wrong-secret failures', async () => {
    await withIdentity(async ({ owner, setClock, enroll }) => {
      await enroll('abcdefghijklmno');
      for (let attempt = 0; attempt < 3; attempt += 1) {
        expect(
          await Effect.runPromise(
            owner.verifyPassphrase({
              humanId: humanId('human-1'),
              secret: 'wrong secret value',
            }),
          ),
        ).toEqual({ kind: 'wrong-secret' });
      }
      const firstCooldownAt = Date.UTC(2026, 8, 22) + 1_000;
      expect(
        await Effect.runPromise(
          owner.verifyPassphrase({
            humanId: humanId('human-1'),
            secret: 'abcdefghijklmno',
          }),
        ),
      ).toEqual({ kind: 'cooldown', notBefore: firstCooldownAt });
      setClock(firstCooldownAt);
      expect(
        await Effect.runPromise(
          owner.verifyPassphrase({
            humanId: humanId('human-1'),
            secret: 'abcdefghijklmno',
          }),
        ),
      ).toEqual({ kind: 'verified', humanId: humanId('human-1') });
      for (let attempt = 0; attempt < 3; attempt += 1) {
        expect(
          await Effect.runPromise(
            owner.verifyPassphrase({
              humanId: humanId('human-1'),
              secret: 'wrong secret value',
            }),
          ),
        ).toEqual({ kind: 'wrong-secret' });
      }
      expect(
        await Effect.runPromise(
          owner.verifyPassphrase({
            humanId: humanId('human-1'),
            secret: 'abcdefghijklmno',
          }),
        ),
      ).toEqual({
        kind: 'cooldown',
        notBefore: firstCooldownAt + 1_000,
      });
    });
  });

  it('admits one concurrent attempt per credential when one throttle slot is available', async () => {
    await withIdentity(async ({ resource, clock, admission, enroll }) => {
      await enroll('abcdefghijklmno');
      await Effect.runPromise(
        resource.write((context) =>
          Effect.sync(() =>
            resource
              .writeTransaction(context)
              .execute(
                'INSERT INTO stendar_identity_authentication_throttle (human_id, failed_attempt_count, not_before_milliseconds, admission_version, admitted_version, admitted_epoch) VALUES (?, 2, NULL, 0, NULL, NULL)',
                [humanId('human-1')],
              ),
          ),
        ),
      );
      const derivationStarted = Deferred.makeUnsafe<void>();
      const releaseDerivation = Deferred.makeUnsafe<void>();
      let calls = 0;
      const concurrentOwner = createIdentityOwner({
        resource,
        clock,
        admission,
        derivation: {
          derive: ({ normalizedSecret, salt }) =>
            Effect.gen(function* () {
              calls += 1;
              yield* Deferred.succeed(derivationStarted, undefined);
              yield* Deferred.await(releaseDerivation);
              return {
                kind: 'derived' as const,
                verifier: new Uint8Array(
                  createHash('sha256').update(normalizedSecret).update(salt).digest(),
                ),
              };
            }),
        },
        access: {
          queryRows: (context, sql, parameters) =>
            resource.readTransaction(context).queryRows(sql, parameters),
          execute: (context, sql, parameters) =>
            resource.writeTransaction(context).execute(sql, parameters),
        },
      });
      const first = Effect.runPromise(
        concurrentOwner.verifyPassphrase({
          humanId: humanId('human-1'),
          secret: 'wrong secret value',
        }),
      );
      await Effect.runPromise(Deferred.await(derivationStarted));
      const second = Effect.runPromise(
        concurrentOwner.verifyPassphrase({
          humanId: humanId('human-1'),
          secret: 'wrong secret value',
        }),
      );
      await Effect.runPromise(Deferred.succeed(releaseDerivation, undefined));
      await expect(first).resolves.toEqual({ kind: 'wrong-secret' });
      await expect(second).resolves.toEqual({
        kind: 'cooldown',
        notBefore: Date.UTC(2026, 8, 22) + 1_000,
      });
      expect(calls).toBe(1);
    });
  });

  it('uses a durable throttle-row compare-and-set across separate database resources', async () => {
    await withIdentity(async ({ resource, databasePath, clock, admission, enroll }) => {
      await enroll('abcdefghijklmno');
      const derivationStarted = Deferred.makeUnsafe<void>();
      const releaseDerivation = Deferred.makeUnsafe<void>();
      let calls = 0;
      const runtimeEpoch = 'identity-test-runtime';
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const secondResource = yield* openSqliteProductDatabase({
              databasePath,
              busyTimeoutMs: 250,
            });
            if (secondResource.kind !== 'healthy') throw new Error('expected healthy database');
            const secondAdmission = yield* acquireAuthenticationAdmissionController();
            const derivation = {
              derive: ({
                normalizedSecret,
                salt,
              }: {
                readonly normalizedSecret: Uint8Array;
                readonly salt: Uint8Array;
              }) =>
                Effect.gen(function* () {
                  calls += 1;
                  yield* Deferred.succeed(derivationStarted, undefined);
                  yield* Deferred.await(releaseDerivation);
                  return {
                    kind: 'derived' as const,
                    verifier: new Uint8Array(
                      createHash('sha256').update(normalizedSecret).update(salt).digest(),
                    ),
                  };
                }),
            };
            const accessFor = (resource: SqliteProductDatabaseResource) => ({
              queryRows: (
                context: TransactionContext,
                sql: string,
                parameters?: readonly unknown[],
              ) => resource.readTransaction(context).queryRows(sql, parameters),
              execute: (
                context: TransactionContext,
                sql: string,
                parameters?: readonly unknown[],
              ) => resource.writeTransaction(context).execute(sql, parameters),
            });
            const firstOwner = createIdentityOwner({
              resource,
              clock,
              admission,
              derivation,
              access: accessFor(resource),
              runtimeEpoch,
            });
            const secondOwner = createIdentityOwner({
              resource: secondResource,
              clock,
              admission: secondAdmission,
              derivation,
              access: accessFor(secondResource),
              runtimeEpoch,
            });
            const first = Effect.runPromise(
              firstOwner.verifyPassphrase({
                humanId: humanId('human-1'),
                secret: 'wrong secret value',
              }),
            );
            yield* Deferred.await(derivationStarted);
            const second = Effect.runPromise(
              secondOwner.verifyPassphrase({
                humanId: humanId('human-1'),
                secret: 'wrong secret value',
              }),
            );
            yield* Deferred.succeed(releaseDerivation, undefined);
            yield* Effect.promise(async () => {
              await expect(first).resolves.toEqual({ kind: 'wrong-secret' });
              await expect(second).resolves.toMatchObject({ kind: 'cooldown' });
            });
          }),
        ),
      );
      expect(calls).toBe(1);
    });
  });

  it('keeps the running derivation slot until port completion after caller cancellation', async () => {
    await withIdentity(async ({ resource, clock, admission }) => {
      const secret = 'abcdefghijklmno';
      const encoded = new TextEncoder().encode(secret);
      await Effect.runPromise(
        resource.write((context) =>
          Effect.sync(() => {
            for (let index = 2; index <= 3; index += 1) {
              resource
                .writeTransaction(context)
                .execute(
                  "INSERT INTO stendar_identity_humans (id, display_name, authority_state, authority_epoch, created_at) VALUES (?, ?, 'active', 1, ?)",
                  [`human-${index}`, `Human ${index}`, '2026-09-22T00:00:00.000Z'],
                );
            }
            for (let index = 1; index <= 3; index += 1) {
              const salt = Buffer.alloc(16, index);
              const verifier = createHash('sha256').update(encoded).update(salt).digest();
              resource
                .writeTransaction(context)
                .execute(
                  "INSERT INTO stendar_identity_passphrase_authenticators (human_id, method, profile_id, encoding_version, salt, verifier, credential_version, revocation_version) VALUES (?, 'passphrase', ?, ?, ?, ?, 1, 0)",
                  [
                    `human-${index}`,
                    PASSPHRASE_SCRYPT_PROFILE_ID,
                    'passphrase-encoding.v1',
                    salt,
                    verifier,
                  ],
                );
            }
          }),
        ),
      );
      const firstStarted = Deferred.makeUnsafe<void>();
      const releaseFirst = Deferred.makeUnsafe<void>();
      const secondStarted = Deferred.makeUnsafe<void>();
      let completions = 0;
      const owner = createIdentityOwner({
        resource,
        clock,
        admission,
        derivation: {
          derive: ({ normalizedSecret, salt }) =>
            Effect.gen(function* () {
              const call = completions;
              if (call === 0) {
                yield* Deferred.succeed(firstStarted, undefined);
                yield* Deferred.await(releaseFirst);
              } else {
                yield* Deferred.succeed(secondStarted, undefined);
              }
              completions += 1;
              return {
                kind: 'derived' as const,
                verifier: new Uint8Array(
                  createHash('sha256').update(normalizedSecret).update(salt).digest(),
                ),
              };
            }),
        },
        access: {
          queryRows: (context, sql, parameters) =>
            resource.readTransaction(context).queryRows(sql, parameters),
          execute: (context, sql, parameters) =>
            resource.writeTransaction(context).execute(sql, parameters),
        },
      });
      await Effect.runPromise(
        Effect.gen(function* () {
          const first = yield* Effect.forkChild(
            owner.verifyPassphrase({ humanId: humanId('human-1'), secret }),
          );
          yield* Deferred.await(firstStarted);
          yield* Fiber.interrupt(first);
          const second = yield* Effect.forkChild(
            owner.verifyPassphrase({ humanId: humanId('human-2'), secret }),
          );
          yield* Effect.yieldNow;
          expect(completions).toBe(0);
          yield* Deferred.succeed(releaseFirst, undefined);
          yield* Deferred.await(secondStarted);
          expect(completions).toBe(1);
          yield* Fiber.join(second);
          expect(completions).toBe(2);
          expect(
            yield* owner.verifyPassphrase({
              humanId: humanId('human-1'),
              secret,
            }),
          ).toEqual({ kind: 'verified', humanId: humanId('human-1') });
        }),
      );
    });
  });

  it('runs one derivation, queues eight, and rejects the tenth concurrent credential', async () => {
    await withIdentity(async ({ resource, clock, admission }) => {
      const secret = 'abcdefghijklmno';
      const encoded = new TextEncoder().encode(secret);
      await Effect.runPromise(
        resource.write((context) =>
          Effect.sync(() => {
            for (let index = 2; index <= 10; index += 1) {
              resource
                .writeTransaction(context)
                .execute(
                  "INSERT INTO stendar_identity_humans (id, display_name, authority_state, authority_epoch, created_at) VALUES (?, ?, 'active', 1, ?)",
                  [`human-${index}`, `Human ${index}`, '2026-09-22T00:00:00.000Z'],
                );
            }
            for (let index = 1; index <= 10; index += 1) {
              const salt = Buffer.alloc(16, index);
              const verifier = createHash('sha256').update(encoded).update(salt).digest();
              resource
                .writeTransaction(context)
                .execute(
                  "INSERT INTO stendar_identity_passphrase_authenticators (human_id, method, profile_id, encoding_version, salt, verifier, credential_version, revocation_version) VALUES (?, 'passphrase', ?, ?, ?, ?, 1, 0)",
                  [
                    `human-${index}`,
                    PASSPHRASE_SCRYPT_PROFILE_ID,
                    'passphrase-encoding.v1',
                    salt,
                    verifier,
                  ],
                );
            }
          }),
        ),
      );
      const derivationStarted = Deferred.makeUnsafe<void>();
      const releaseDerivation = Deferred.makeUnsafe<void>();
      let calls = 0;
      const owner = createIdentityOwner({
        resource,
        clock,
        admission,
        derivation: {
          derive: ({ normalizedSecret, salt }) =>
            Effect.gen(function* () {
              calls += 1;
              yield* Deferred.succeed(derivationStarted, undefined);
              yield* Deferred.await(releaseDerivation);
              return {
                kind: 'derived' as const,
                verifier: new Uint8Array(
                  createHash('sha256').update(normalizedSecret).update(salt).digest(),
                ),
              };
            }),
        },
        access: {
          queryRows: (context, sql, parameters) =>
            resource.readTransaction(context).queryRows(sql, parameters),
          execute: (context, sql, parameters) =>
            resource.writeTransaction(context).execute(sql, parameters),
        },
      });
      const attempts = Array.from({ length: 10 }, (_, index) =>
        Effect.runPromise(
          owner.verifyPassphrase({
            humanId: humanId(`human-${index + 1}`),
            secret,
          }),
        ),
      );
      await Effect.runPromise(Deferred.await(derivationStarted));
      expect((await Promise.race(attempts)).kind).toBe('admission-limited');
      await Effect.runPromise(Deferred.succeed(releaseDerivation, undefined));
      const results = await Promise.all(attempts);
      expect(results.filter((result) => result.kind === 'verified')).toHaveLength(9);
      expect(results.filter((result) => result.kind === 'admission-limited')).toHaveLength(1);
      expect(calls).toBe(9);
    });
  });

  it('shares one running derivation and eight waiting admissions across identity owners', async () => {
    await withIdentity(async ({ resource, clock, admission }) => {
      const secret = 'abcdefghijklmno';
      const encoded = new TextEncoder().encode(secret);
      await Effect.runPromise(
        resource.write((context) =>
          Effect.sync(() => {
            for (let index = 2; index <= 10; index += 1) {
              resource
                .writeTransaction(context)
                .execute(
                  "INSERT INTO stendar_identity_humans (id, display_name, authority_state, authority_epoch, created_at) VALUES (?, ?, 'active', 1, ?)",
                  [`human-${index}`, `Human ${index}`, '2026-09-22T00:00:00.000Z'],
                );
            }
            for (let index = 1; index <= 10; index += 1) {
              const salt = Buffer.alloc(16, index);
              const verifier = createHash('sha256').update(encoded).update(salt).digest();
              resource
                .writeTransaction(context)
                .execute(
                  "INSERT INTO stendar_identity_passphrase_authenticators (human_id, method, profile_id, encoding_version, salt, verifier, credential_version, revocation_version) VALUES (?, 'passphrase', ?, ?, ?, ?, 1, 0)",
                  [
                    `human-${index}`,
                    PASSPHRASE_SCRYPT_PROFILE_ID,
                    'passphrase-encoding.v1',
                    salt,
                    verifier,
                  ],
                );
            }
          }),
        ),
      );
      const releaseDerivation = Deferred.makeUnsafe<void>();
      let calls = 0;
      const derivation = {
        derive: ({
          normalizedSecret,
          salt,
        }: {
          readonly normalizedSecret: Uint8Array;
          readonly salt: Uint8Array;
        }) =>
          Effect.gen(function* () {
            calls += 1;
            yield* Deferred.await(releaseDerivation);
            return {
              kind: 'derived' as const,
              verifier: new Uint8Array(
                createHash('sha256').update(normalizedSecret).update(salt).digest(),
              ),
            };
          }),
      };
      const access = {
        queryRows: (context: TransactionContext, sql: string, parameters?: readonly unknown[]) =>
          resource.readTransaction(context).queryRows(sql, parameters),
        execute: (context: TransactionContext, sql: string, parameters?: readonly unknown[]) =>
          resource.writeTransaction(context).execute(sql, parameters),
      };
      const firstOwner = createIdentityOwner({ resource, clock, admission, derivation, access });
      const secondOwner = createIdentityOwner({ resource, clock, admission, derivation, access });
      const attempts = Array.from({ length: 10 }, (_, index) =>
        Effect.runPromise(
          (index % 2 === 0 ? firstOwner : secondOwner).verifyPassphrase({
            humanId: humanId(`human-${index + 1}`),
            secret,
          }),
        ),
      );
      expect((await Promise.race(attempts)).kind).toBe('admission-limited');
      expect(calls).toBe(1);
      await Effect.runPromise(Deferred.succeed(releaseDerivation, undefined));
      const results = await Promise.all(attempts);
      expect(results.filter((result) => result.kind === 'verified')).toHaveLength(9);
      expect(results.filter((result) => result.kind === 'admission-limited')).toHaveLength(1);
    });
  });

  it('continues a queued derivation after its waiting caller is cancelled', async () => {
    await withIdentity(async ({ resource, clock, admission }) => {
      const secret = 'abcdefghijklmno';
      const encoded = new TextEncoder().encode(secret);
      await Effect.runPromise(
        resource.write((context) =>
          Effect.sync(() => {
            resource
              .writeTransaction(context)
              .execute(
                "INSERT INTO stendar_identity_humans (id, display_name, authority_state, authority_epoch, created_at) VALUES ('human-2', 'Human 2', 'active', 1, '2026-09-22T00:00:00.000Z')",
              );
            for (let index = 1; index <= 2; index += 1) {
              const salt = Buffer.alloc(16, index);
              const verifier = createHash('sha256').update(encoded).update(salt).digest();
              resource
                .writeTransaction(context)
                .execute(
                  "INSERT INTO stendar_identity_passphrase_authenticators (human_id, method, profile_id, encoding_version, salt, verifier, credential_version, revocation_version) VALUES (?, 'passphrase', ?, ?, ?, ?, 1, 0)",
                  [
                    `human-${index}`,
                    PASSPHRASE_SCRYPT_PROFILE_ID,
                    'passphrase-encoding.v1',
                    salt,
                    verifier,
                  ],
                );
            }
          }),
        ),
      );
      const firstStarted = Deferred.makeUnsafe<void>();
      const releaseFirst = Deferred.makeUnsafe<void>();
      const secondCompleted = Deferred.makeUnsafe<void>();
      let calls = 0;
      const owner = createIdentityOwner({
        resource,
        clock,
        admission,
        derivation: {
          derive: ({ normalizedSecret, salt }) =>
            Effect.gen(function* () {
              calls += 1;
              if (calls === 1) {
                yield* Deferred.succeed(firstStarted, undefined);
                yield* Deferred.await(releaseFirst);
              } else {
                yield* Deferred.succeed(secondCompleted, undefined);
              }
              return {
                kind: 'derived' as const,
                verifier: new Uint8Array(
                  createHash('sha256').update(normalizedSecret).update(salt).digest(),
                ),
              };
            }),
        },
        access: {
          queryRows: (context, sql, parameters) =>
            resource.readTransaction(context).queryRows(sql, parameters),
          execute: (context, sql, parameters) =>
            resource.writeTransaction(context).execute(sql, parameters),
        },
      });
      await Effect.runPromise(
        Effect.gen(function* () {
          const first = yield* Effect.forkChild(
            owner.verifyPassphrase({ humanId: humanId('human-1'), secret }),
          );
          yield* Deferred.await(firstStarted);
          const second = yield* Effect.forkChild(
            owner.verifyPassphrase({ humanId: humanId('human-2'), secret }),
          );
          yield* Effect.yieldNow;
          yield* Fiber.interrupt(second);
          expect(calls).toBe(1);
          yield* Deferred.succeed(releaseFirst, undefined);
          yield* Deferred.await(secondCompleted);
          yield* Fiber.join(first);
          expect(calls).toBe(2);
          let result = yield* owner.verifyPassphrase({
            humanId: humanId('human-2'),
            secret,
          });
          for (let attempt = 0; result.kind === 'cooldown' && attempt < 20; attempt += 1) {
            yield* Effect.yieldNow;
            result = yield* owner.verifyPassphrase({
              humanId: humanId('human-2'),
              secret,
            });
          }
          expect(result).toEqual({ kind: 'verified', humanId: humanId('human-2') });
        }),
      );
    });
  });

  it('does not perpetual-cooldown a later same-epoch verify after interrupt between durable admit and derivation', async () => {
    await withIdentity(async ({ resource, clock, admission, enroll }) => {
      const secret = 'abcdefghijklmno';
      const access = {
        queryRows: (context: TransactionContext, sql: string, parameters?: readonly unknown[]) =>
          resource.readTransaction(context).queryRows(sql, parameters),
        execute: (context: TransactionContext, sql: string, parameters?: readonly unknown[]) =>
          resource.writeTransaction(context).execute(sql, parameters),
      };
      const hashVerifier = (normalizedSecret: Uint8Array, salt: Uint8Array) =>
        new Uint8Array(createHash('sha256').update(normalizedSecret).update(salt).digest());
      await enroll(secret);
      const admitCommitted = Deferred.makeUnsafe<void>();
      const releaseDerivation = Deferred.makeUnsafe<void>();
      let admitSignaled = false;
      const owner = createIdentityOwner({
        resource: {
          ...resource,
          write: (operation) =>
            Effect.gen(function* () {
              const result = yield* resource.write(operation);
              const row = yield* resource.read((context) =>
                Effect.sync(
                  () =>
                    columnsOf(
                      resource
                        .readTransaction(context)
                        .queryRows(
                          'SELECT admitted_version FROM stendar_identity_authentication_throttle WHERE human_id = ?',
                          [humanId('human-1')],
                        ),
                    )[0],
                ),
              );
              if (!admitSignaled && typeof row?.admitted_version === 'number') {
                admitSignaled = true;
                yield* Deferred.succeed(admitCommitted, undefined);
                for (let index = 0; index < 32; index += 1) {
                  yield* Effect.yieldNow;
                }
              }
              return result;
            }),
        },
        clock,
        admission,
        derivation: {
          derive: ({ normalizedSecret, salt }) =>
            Effect.gen(function* () {
              yield* Deferred.await(releaseDerivation);
              return {
                kind: 'derived' as const,
                verifier: hashVerifier(normalizedSecret, salt),
              };
            }),
        },
        access,
      });
      await Effect.runPromise(
        Effect.gen(function* () {
          const first = yield* Effect.forkChild(
            owner.verifyPassphrase({ humanId: humanId('human-1'), secret }),
          );
          yield* Deferred.await(admitCommitted);
          yield* Fiber.interrupt(first);
          yield* Deferred.succeed(releaseDerivation, undefined);
          let result = yield* owner.verifyPassphrase({
            humanId: humanId('human-1'),
            secret,
          });
          for (let attempt = 0; result.kind === 'cooldown' && attempt < 40; attempt += 1) {
            yield* Effect.yieldNow;
            result = yield* owner.verifyPassphrase({
              humanId: humanId('human-1'),
              secret,
            });
          }
          expect(result).toEqual({ kind: 'verified', humanId: humanId('human-1') });
        }),
      );
    });
  });

  it('recovers a foreign-epoch durable admission and then verifies the correct secret', async () => {
    await withIdentity(async ({ owner, resource, enroll }) => {
      await enroll('abcdefghijklmno');
      await Effect.runPromise(
        resource.write((context) =>
          Effect.sync(() =>
            resource
              .writeTransaction(context)
              .execute(
                'INSERT INTO stendar_identity_authentication_throttle (human_id, failed_attempt_count, not_before_milliseconds, admission_version, admitted_version, admitted_epoch) VALUES (?, 0, NULL, 1, 1, ?)',
                [humanId('human-1'), 'foreign-runtime-epoch'],
              ),
          ),
        ),
      );
      expect(
        await Effect.runPromise(
          owner.verifyPassphrase({
            humanId: humanId('human-1'),
            secret: 'abcdefghijklmno',
          }),
        ),
      ).toEqual({ kind: 'verified', humanId: humanId('human-1') });
    });
  });
});

describe('authentication throttle across runtime epochs', () => {
  const seedThrottleRow = (
    resource: SqliteProductDatabaseResource,
    row: {
      readonly failedAttemptCount: number;
      readonly admittedVersion: number | null;
      readonly admittedEpoch: string | null;
    },
  ) =>
    Effect.runPromise(
      resource.write((context) =>
        Effect.sync(() =>
          resource
            .writeTransaction(context)
            .execute(
              'INSERT INTO stendar_identity_authentication_throttle (human_id, failed_attempt_count, not_before_milliseconds, admission_version, admitted_version, admitted_epoch) VALUES (?, ?, NULL, 1, ?, ?)',
              [humanId('human-1'), row.failedAttemptCount, row.admittedVersion, row.admittedEpoch],
            ),
        ),
      ),
    );
  const readThrottleRow = (resource: SqliteProductDatabaseResource) =>
    Effect.runPromise(
      resource.read((context) =>
        Effect.sync(
          () =>
            columnsOf(
              resource
                .readTransaction(context)
                .queryRows(
                  'SELECT failed_attempt_count, not_before_milliseconds FROM stendar_identity_authentication_throttle WHERE human_id = ?',
                  [humanId('human-1')],
                ),
            )[0],
        ),
      ),
    );

  it('counts an admitted guess left by an earlier runtime epoch as one failure without a cooldown', async () => {
    await withIdentity(async ({ resource, access, clock, admission }) => {
      await seedThrottleRow(resource, {
        failedAttemptCount: 0,
        admittedVersion: 1,
        admittedEpoch: 'earlier-runtime-epoch',
      });
      const admitted = await Effect.runPromise(
        createAuthenticationThrottle({ resource, access, clock, admission }).admit(
          humanId('human-1'),
        ),
      );
      expect(admitted.kind).toBe('admitted');
      expect(await readThrottleRow(resource)).toEqual({
        failed_attempt_count: 1,
        not_before_milliseconds: null,
      });
    });
  });

  it('counts an admitted guess left by an earlier daemon on the same clock epoch as one failure, then verifies the correct secret', async () => {
    await withIdentity(async ({ owner, resource, access, clock, admission, enroll }) => {
      await enroll('abcdefghijklmno');
      await seedThrottleRow(resource, {
        failedAttemptCount: 0,
        admittedVersion: 1,
        admittedEpoch: await Effect.runPromise(clock.monotonicEpoch()),
      });
      const admitted = await Effect.runPromise(
        createAuthenticationThrottle({ resource, access, clock, admission }).admit(
          humanId('human-1'),
        ),
      );
      expect(admitted.kind).toBe('admitted');
      expect(await readThrottleRow(resource)).toEqual({
        failed_attempt_count: 1,
        not_before_milliseconds: null,
      });
      expect(
        await Effect.runPromise(
          owner.verifyPassphrase({ humanId: humanId('human-1'), secret: 'abcdefghijklmno' }),
        ),
      ).toEqual({ kind: 'verified', humanId: humanId('human-1') });
    });
  });

  it('leaves the failure count unchanged when a new runtime epoch finds no admitted guess', async () => {
    await withIdentity(async ({ resource, access, clock, admission }) => {
      await seedThrottleRow(resource, {
        failedAttemptCount: 1,
        admittedVersion: null,
        admittedEpoch: null,
      });
      const admitted = await Effect.runPromise(
        createAuthenticationThrottle({ resource, access, clock, admission }).admit(
          humanId('human-1'),
        ),
      );
      expect(admitted.kind).toBe('admitted');
      expect(await readThrottleRow(resource)).toEqual({
        failed_attempt_count: 1,
        not_before_milliseconds: null,
      });
    });
  });

  it('starts the one-second cooldown when a guess left by an earlier runtime epoch is the third failure', async () => {
    await withIdentity(async ({ resource, access, clock, admission }) => {
      const now = Date.UTC(2026, 8, 22);
      await seedThrottleRow(resource, {
        failedAttemptCount: 2,
        admittedVersion: 1,
        admittedEpoch: 'earlier-runtime-epoch',
      });
      expect(
        await Effect.runPromise(
          createAuthenticationThrottle({ resource, access, clock, admission }).admit(
            humanId('human-1'),
          ),
        ),
      ).toEqual({ kind: 'cooldown', notBefore: now + 1_000 });
      expect(await readThrottleRow(resource)).toEqual({
        failed_attempt_count: 3,
        not_before_milliseconds: now + 1_000,
      });
    });
  });
});
