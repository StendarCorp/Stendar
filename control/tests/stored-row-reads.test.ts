import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MessagingChannelIdSchema,
  MessagingCredentialHandleSchema,
  TelegramChatIdSchema,
  TelegramUserIdSchema,
} from '@stendar/control/authority/messaging';
import { setAgentCardApprovals } from '@stendar/control/authority/approval-settings/assembly';
import {
  AUDIT_PERSISTENCE_DEFINITIONS,
  appendAuditRecord,
  makeAuditPersistence,
} from '@stendar/control/audit/assembly';
import {
  MESSAGING_PERSISTENCE_DEFINITIONS,
  claimMessagingStartCode,
  countOpenPairedPhones,
  createMessagingChannel,
} from '@stendar/control/authority/messaging/assembly';
import { proposerCredentialCurrent } from '@stendar/control/coordination/financial-support';
import { humanId } from '@stendar/control/identity';
import {
  IDENTITY_PERSISTENCE_DEFINITIONS,
  commitEnrollmentHuman,
  createIdentityOwner,
  recoverAuthenticator,
} from '@stendar/control/identity/assembly';
import {
  CREDENTIAL_OS_ACCOUNT_PERSISTENCE_DEFINITIONS,
  CREDENTIAL_PERSISTENCE_DEFINITIONS,
  createCredentialOwner,
  credentialId,
  decisionReference,
} from '@stendar/control/identity/credentials/assembly';
import { decideAsOwner } from '@stendar/control/identity/owner/assembly';
import {
  RECOVERY_CODE_PERSISTENCE_DEFINITIONS,
  canonicalRecoveryCode,
  commitEnrollmentRecoverySet,
  generateRecoveryCodeMaterial,
  recoveryCodeSetId,
  useRecoveryCodeForOwnerSelection,
} from '@stendar/control/identity/recovery/assembly';
import {
  AUTHENTICATION_SETTINGS_PERSISTENCE_DEFINITION,
  writeSessionLifetime,
} from '@stendar/control/identity/sessions/assembly';
import {
  AUTHENTICATION_THROTTLE_PERSISTENCE_DEFINITION,
  acquireAuthenticationAdmissionController,
  createAuthenticationThrottle,
} from '@stendar/control/identity/throttle/assembly';
import {
  LIFECYCLE_PERSISTENCE_DEFINITIONS,
  LINEAGE_POSTURE_PERSISTENCE_DEFINITIONS,
  makeLifecyclePersistence,
  markInstallationIdentityGenerationPublished,
  recordLineagePosture,
} from '@stendar/control/lifecycle/assembly';
import {
  PASSPHRASE_SCRYPT_LEGACY_PROFILE_ID,
  PASSPHRASE_SCRYPT_PROFILE_ID,
  StoredRows,
  attemptRead,
  monotonicEpoch,
  type StoredColumns,
  type TransactionContext,
  type TrustedClockResource,
} from '@stendar/control/resources';
import { commitEnrolledPassphrase } from './support/enrolled-passphrase.js';
import { ownerGrant, recordFixtureOwner } from './support/owner-decision.js';
import { openSqliteTestDatabase, type SqliteTestDatabase } from './support/sqlite-test-database.js';
import {
  columnsAsked,
  rowsDecoded,
  watchedAccess,
  withColumns,
  type Answer,
  type Answers,
  type ReadStep,
} from './support/watched-rows.js';

const recordedAt = '2026-09-22T00:00:00.000Z';
const wallClock = Date.parse(recordedAt);
const member = humanId('human-1');
const secret = 'abcdefghijklmno';
const directories: string[] = [];
const context = {} as TransactionContext;

const accessOf = watchedAccess;

const clock: TrustedClockResource = {
  monotonicEpoch: () => Effect.succeed(monotonicEpoch('stored-row-reads')),
  monotonicNow: () => Effect.succeed(wallClock),
  wallClockNow: () => Effect.succeed(wallClock),
  withCheckpoint: (observe) => observe(() => clock.readCheckpoint()),
  readCheckpoint: () =>
    Effect.succeed({
      wallClockMilliseconds: wallClock,
      monotonicMilliseconds: wallClock,
      monotonicEpoch: monotonicEpoch('stored-row-reads'),
      status: 'trusted',
      lastTrustedWallClockMilliseconds: wallClock,
    }),
};

const withStorage = <A>(run: (resource: SqliteTestDatabase) => Promise<A>): Promise<A> => {
  const directory = mkdtempSync(join(tmpdir(), 'stendar-stored-row-reads-'));
  directories.push(directory);
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const resource = yield* openSqliteTestDatabase(join(directory, 'product.sqlite'));
        yield* resource.write((context) =>
          Effect.sync(() => {
            for (const { createStatement } of [
              ...IDENTITY_PERSISTENCE_DEFINITIONS,
              ...CREDENTIAL_PERSISTENCE_DEFINITIONS,
              ...CREDENTIAL_OS_ACCOUNT_PERSISTENCE_DEFINITIONS,
              ...RECOVERY_CODE_PERSISTENCE_DEFINITIONS,
              AUTHENTICATION_SETTINGS_PERSISTENCE_DEFINITION,
              AUTHENTICATION_THROTTLE_PERSISTENCE_DEFINITION,
              ...LIFECYCLE_PERSISTENCE_DEFINITIONS,
              ...LINEAGE_POSTURE_PERSISTENCE_DEFINITIONS,
              ...MESSAGING_PERSISTENCE_DEFINITIONS,
              ...AUDIT_PERSISTENCE_DEFINITIONS,
            ]) {
              resource.writeTransaction(context).execute(createStatement);
            }
            commitEnrollmentHuman(context, {
              access: accessOf(resource),
              human: { id: member, displayName: 'Avery', createdAt: recordedAt },
            });
          }),
        );
        return yield* Effect.promise(() => run(resource));
      }),
    ),
  );
};

const write = <A>(
  resource: SqliteTestDatabase,
  operation: (context: TransactionContext) => A,
): Promise<A> =>
  Effect.runPromise(resource.write((context) => Effect.sync(() => operation(context))));

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

const derivation = {
  derive: ({ salt }: { readonly salt: Uint8Array }) =>
    Effect.succeed({
      kind: 'derived' as const,
      verifier: new Uint8Array(32).fill(salt.byteLength),
    }),
};

const issuedCredential = (resource: SqliteTestDatabase) =>
  write(resource, (context) => {
    const owner = createCredentialOwner({
      access: accessOf(resource),
      scopes: ['audit.read', 'identity.read'],
    });
    const issued = owner.issueCredential(context, {
      kind: 'agent',
      displayName: 'Ledger agent',
      decidingHumanId: member,
      decisionReference: decisionReference('decision-1'),
      scopes: ['identity.read'],
      issuedAt: recordedAt,
    });
    if (issued.kind !== 'issued') throw new Error('the credential was not issued');
    return credentialId(issued.credential.id);
  });

const ownerOver = (resource: SqliteTestDatabase, answers: Answers) =>
  createCredentialOwner({
    access: accessOf(resource, answers),
    scopes: ['audit.read', 'identity.read'],
  });

const enrolledPassphrase = (resource: SqliteTestDatabase) =>
  Effect.runPromise(
    commitEnrolledPassphrase({
      resource,
      access: accessOf(resource),
      derivation,
      humanId: member,
      secret,
    }),
  );

const throttleOver = (resource: SqliteTestDatabase, answers: Answers) =>
  Effect.map(acquireAuthenticationAdmissionController(), (admission) =>
    createAuthenticationThrottle({
      resource,
      access: accessOf(resource, answers),
      clock,
      admission,
      runtimeEpoch: 'epoch-1',
    }),
  );

const changedRows = 'SELECT changes()';
const tableCount = 'SELECT COUNT(*) AS count FROM sqlite_schema';
const namedTable = `${tableCount} WHERE type = 'table' AND name = ?`;

const historyOver = (resource: SqliteTestDatabase, answers: Answers) =>
  makeLifecyclePersistence({ read: resource.read, access: accessOf(resource, answers) });

const onceEach: readonly {
  readonly change: string;
  readonly run: (resource: SqliteTestDatabase, count: Answer) => Promise<unknown>;
  readonly applied: unknown;
  readonly refused: unknown;
}[] = [
  {
    change: 'an authenticator recovery',
    applied: 'recovered',
    refused: 'failed',
    run: async (resource, count) => {
      await enrolledPassphrase(resource);
      return write(resource, (context) => {
        recoverAuthenticator(context, {
          access: accessOf(resource, [[changedRows, count]]),
          humanId: member,
          expectedCredentialVersion: 1,
          expectedRevocationVersion: 0,
          profileId: PASSPHRASE_SCRYPT_PROFILE_ID,
          salt: new Uint8Array(16),
          verifier: new Uint8Array(32),
        });
        return 'recovered';
      }).catch(() => 'failed');
    },
  },
  {
    change: 'the upgrade of an older passphrase profile',
    applied: { kind: 'verified', humanId: member },
    refused: { kind: 'credential-stale' },
    run: async (resource, count) => {
      await enrolledPassphrase(resource);
      await write(resource, (context) => {
        accessOf(resource).execute(
          context,
          'UPDATE stendar_identity_passphrase_authenticators SET profile_id = ?',
          [PASSPHRASE_SCRYPT_LEGACY_PROFILE_ID],
        );
      });
      let upgraded = false;
      const onlyOfUpgrade: Answer = (stored) => {
        if (!upgraded) return stored;
        upgraded = false;
        return count(stored);
      };
      const access = accessOf(resource, [[changedRows, onlyOfUpgrade]]);
      return Effect.runPromise(
        Effect.scoped(
          Effect.flatMap(acquireAuthenticationAdmissionController(), (admission) =>
            createIdentityOwner({
              resource,
              clock,
              admission,
              derivation,
              access: {
                queryRows: access.queryRows,
                execute: (context, sql, parameters) => {
                  upgraded = sql.startsWith('UPDATE stendar_identity_passphrase_authenticators');
                  access.execute(context, sql, parameters);
                },
              },
            }).verifyPassphrase({ humanId: member, secret }),
          ),
        ),
      );
    },
  },
  {
    change: 'a change of the scopes of a credential',
    applied: 'changed',
    refused: 'rejected',
    run: async (resource, count) => {
      const issued = await issuedCredential(resource);
      return write(
        resource,
        (context) =>
          ownerOver(resource, [[changedRows, count]]).changeCredentialScopes(context, {
            credentialId: issued,
            scopes: ['audit.read'],
          }).kind,
      );
    },
  },
  {
    change: 'a revocation',
    applied: 'revoked',
    refused: 'already-revoked',
    run: async (resource, count) => {
      const issued = await issuedCredential(resource);
      return write(
        resource,
        (context) =>
          ownerOver(resource, [[changedRows, count]]).revokeCredential(context, {
            credentialId: issued,
            actor: { kind: 'human', humanId: member },
            revokedAt: recordedAt,
          }).kind,
      );
    },
  },
  {
    change: 'a new session lifetime',
    applied: 'written',
    refused: 'stale-version',
    run: (resource, count) =>
      write(resource, (context) =>
        writeSessionLifetime(context, {
          access: accessOf(resource, [[changedRows, count]]),
          lifetimeMinutes: 20,
          expectedVersion: 0,
        }),
      ),
  },
  {
    change: 'the admission of a passphrase guess',
    applied: 'admitted',
    refused: 'cooldown',
    run: (resource, count) =>
      Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const throttle = yield* throttleOver(resource, [[changedRows, count]]);
            return (yield* throttle.admit(member)).kind;
          }),
        ),
      ),
  },
  {
    change: 'the completion of a passphrase guess',
    applied: 'completed',
    refused: 'failed',
    run: (resource, count) =>
      Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const admitted = yield* (yield* throttleOver(resource, [])).admit(member);
            if (admitted.kind !== 'admitted') throw new Error('the guess was not admitted');
            const throttle = yield* throttleOver(resource, [[changedRows, count]]);
            yield* throttle.complete(member, admitted.token, 'success');
            return 'completed';
          }),
        ),
      ).catch(() => 'failed'),
  },
  {
    change: 'the publication of an installation identity',
    applied: 'published',
    refused: 'failed',
    run: (resource, count) =>
      write(resource, (context) => {
        accessOf(resource).execute(
          context,
          "INSERT INTO stendar_lifecycle_installation_identity_generations (generation, installation_id, staging_id, certificate_pem, public_key_fingerprint, not_before, not_after, state) VALUES (1, 'installation-1', 'staging-1', 'certificate', 'fingerprint', ?, ?, 'staged')",
          [recordedAt, recordedAt],
        );
        markInstallationIdentityGenerationPublished(context, {
          access: accessOf(resource, [[changedRows, count]]),
          generation: 1,
        });
        return 'published';
      }).catch(() => 'failed'),
  },
  {
    change: 'the first record of a lineage posture',
    applied: 'recorded',
    refused: 'failed',
    run: (resource, count) =>
      write(resource, (context) => {
        recordLineagePosture(context, {
          access: accessOf(resource, [[namedTable, count]]),
          posture: 'ordinary',
          recordedAt,
        });
        return 'recorded';
      }).catch(() => 'failed'),
  },
  {
    change: 'a read of the migration history',
    applied: [],
    refused: 'failed',
    run: (resource, count) =>
      Effect.runPromise(historyOver(resource, [[namedTable, count]]).readMigrationHistory()).catch(
        () => 'failed',
      ),
  },
];

describe('a step that needs storage to count one', () => {
  it.each(onceEach)('allows $change when storage reports the number 1', async (site) => {
    expect(await withStorage((resource) => site.run(resource, (stored) => stored))).toEqual(
      site.applied,
    );
  });

  it.each(
    onceEach.flatMap((site) =>
      [
        { reported: 'no row', rows: [] },
        { reported: 'a row without a count', rows: [{}] },
        { reported: '0', rows: [{ count: 0 }] },
        { reported: 'the text 1', rows: [{ count: '1' }] },
        { reported: 'the wide integer 1', rows: [{ count: 1n }] },
        { reported: 'true', rows: [{ count: true }] },
      ].map((report) => ({ ...site, ...report })),
    ),
  )('refuses $change when storage reports $reported', async ({ run, rows, refused }) => {
    expect(await withStorage((resource) => run(resource, () => rows))).toEqual(refused);
  });
});

describe('a database without a migration history', () => {
  const historyWhenTablesCount = (rows: readonly StoredColumns[]) =>
    withStorage((resource) =>
      Effect.runPromise(
        historyOver(resource, [
          [namedTable, () => [{ count: 0 }]],
          [tableCount, () => rows],
        ]).readMigrationHistory(),
      ),
    );

  it('is new when storage counts the number 0 of tables', async () => {
    expect(await historyWhenTablesCount([{ count: 0 }])).toEqual([]);
  });

  it.each([
    { reported: 'no row', rows: [] },
    { reported: 'a row without a count', rows: [{}] },
    { reported: 'the text 0', rows: [{ count: '0' }] },
    { reported: 'the wide integer 0', rows: [{ count: 0n }] },
    { reported: 'false', rows: [{ count: false }] },
  ])('is refused as damaged when storage reports $reported', async ({ rows }) => {
    await expect(historyWhenTablesCount(rows)).rejects.toMatchObject({
      kind: 'MissingMigrationHistory',
    });
  });
});

describe('a count that storage reports', () => {
  it.each([
    { reported: 'no row', rows: [] },
    { reported: 'a row without a count', rows: [{}] },
  ])('names what is missing from the count of paired phones after $reported', ({ rows }) => {
    const access = { execute: () => undefined, queryRows: () => new StoredRows(context, rows) };
    expect(() => countOpenPairedPhones(context, { access, humanId: member })).toThrow(
      'invalid count',
    );
  });
});

describe('the order in which stored rows are read', () => {
  const startCode = 'SELECT start_code_hash';
  const channelId = MessagingChannelIdSchema.parse(`mch_${'a'.repeat(32)}`);
  const startCodeHash = 'a'.repeat(64);

  it('decodes a start code only after its channel is known to wait for one', async () => {
    const steps: ReadStep[] = [];
    const claimed = await withStorage((resource) =>
      write(resource, (context) => {
        createMessagingChannel(context, {
          access: accessOf(resource),
          channelId,
          humanId: member,
          bot: {
            botUserId: TelegramUserIdSchema.parse(7_000_001),
            botUsername: 'stendar_test_bot',
          },
          credentialHandle: MessagingCredentialHandleSchema.parse(`mcr_${'a'.repeat(32)}`),
          startCodeHash,
          startCodeExpiresAt: '2026-09-22T00:10:00.000Z',
          recordedAt,
        });
        return claimMessagingStartCode(context, {
          access: accessOf(resource, [[startCode, (stored) => stored]], steps),
          channelId,
          startCodeHash,
          account: {
            platformUserId: TelegramUserIdSchema.parse(7_000_002),
            chatId: TelegramChatIdSchema.parse(7_000_002),
            displayName: 'Avery',
          },
          nowMilliseconds: wallClock,
          recordedAt,
        });
      }),
    );
    expect(claimed).toBe('claimed');
    expect(rowsDecoded(steps).slice(0, 4)).toEqual([
      `read ${startCode}`,
      'read other',
      'decode other 0',
      `decode ${startCode} 0`,
    ]);
  });

  it('decodes how many credentials a revocation touched only after reading the credential again', async () => {
    const steps: ReadStep[] = [];
    await withStorage(async (resource) => {
      const issued = await issuedCredential(resource);
      await write(resource, (context) =>
        createCredentialOwner({
          access: accessOf(resource, [[changedRows, (stored) => stored]], steps),
          scopes: ['audit.read', 'identity.read'],
        }).revokeCredential(context, {
          credentialId: issued,
          actor: { kind: 'human', humanId: member },
          revokedAt: recordedAt,
        }),
      );
    });
    expect(rowsDecoded(steps).slice(-3)).toEqual([
      'read other',
      'decode other 0',
      `decode ${changedRows} 0`,
    ]);
  });

  it('decodes no recovery code after one that is out of its place', async () => {
    const codes = 'SELECT ordinal, salt';
    const steps: ReadStep[] = [];
    const { codes: shown, records } = generateRecoveryCodeMaterial();
    const compactCode = canonicalRecoveryCode(shown[0]);
    if (compactCode === undefined) throw new Error('the recovery code is not canonical');
    const outOfPlace: Answer = (stored) =>
      stored.map((row, index) => (index === 2 ? { ...row, ordinal: 5 } : row));
    await expect(
      withStorage((resource) =>
        write(resource, (context) => {
          commitEnrollmentRecoverySet(context, {
            access: accessOf(resource),
            choice: 'create',
            humanId: member,
            setId: recoveryCodeSetId(`rcs_${'a'.repeat(32)}`),
            createdAt: recordedAt,
            records,
          });
          return useRecoveryCodeForOwnerSelection(context, {
            access: accessOf(resource, [[codes, outOfPlace]], steps),
            memberId: member,
            compactCode,
            now: wallClock,
          });
        }),
      ),
    ).rejects.toThrow('invalid stored recovery code');
    expect(rowsDecoded(steps).filter((step) => step.startsWith(`decode ${codes}`))).toEqual([
      `decode ${codes} 0`,
      `decode ${codes} 1`,
      `decode ${codes} 2`,
    ]);
  });

  it.each([
    { broken: 'is unreadable', kind: 'modified-record', damage: { recorded_at: 7 } },
    { broken: 'has another ordinal', kind: 'modified-record', damage: { ordinal: 9 } },
    { broken: 'has other contents', kind: 'modified-record', damage: { scope: 'other' } },
  ])('decodes no audit record after one that $broken', async ({ kind, damage }) => {
    const records = 'SELECT rowid AS place, id, ordinal';
    const steps: ReadStep[] = [];
    const verified = await withStorage(async (resource) => {
      const persistence = makeAuditPersistence({ resource, access: accessOf(resource) });
      await write(resource, (context) => {
        for (const id of ['audit-1', 'audit-2', 'audit-3', 'audit-4']) {
          appendAuditRecord(context, {
            persistence,
            record: {
              id,
              recordedAt,
              scope: 'workspace',
              eventType: 'audit.observed',
              evidence: { id },
              actorId: null,
            },
          });
        }
      });
      const damaged: Answer = (stored) =>
        stored.map((row, index) => (index === 1 ? { ...row, ...damage } : row));
      return Effect.runPromise(
        makeAuditPersistence({
          resource,
          access: accessOf(resource, [[records, damaged]], steps),
        }).verify(),
      );
    });
    expect(verified).toMatchObject({
      ok: false,
      checkedRecords: 2,
      firstBreak: { kind, expectedOrdinal: 2 },
    });
    expect(rowsDecoded(steps).filter((step) => step.startsWith(`decode ${records}`))).toEqual([
      `decode ${records} 0`,
      `decode ${records} 1`,
    ]);
  });
});

const identityOver = (resource: SqliteTestDatabase, answers: Answers, steps: ReadStep[]) =>
  Effect.map(acquireAuthenticationAdmissionController(), (admission) =>
    createIdentityOwner({
      resource,
      clock,
      admission,
      derivation,
      access: accessOf(resource, answers, steps),
    }),
  );

const cooldown = 'SELECT not_before_milliseconds, admission_version';
const cardCredential = 'SELECT scopes_json, revoked_at, expires_at';
const proposerCredential = 'SELECT id, revoked_at, revocation_version, expires_at';
const memberAuthority = 'SELECT authority_state, authority_epoch';
const firstWorkspace = 'SELECT id, state FROM stendar_identity_workspaces';
const authenticator = 'SELECT a.credential_version, a.revocation_version, h.authority_state, h.';

type Question = (
  resource: SqliteTestDatabase,
  answers: Answers,
  steps: ReadStep[],
) => Promise<unknown>;

const admitGuess: Question = (resource, answers, steps) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const throttle = createAuthenticationThrottle({
          resource,
          access: accessOf(resource, answers, steps),
          clock,
          admission: yield* acquireAuthenticationAdmissionController(),
          runtimeEpoch: 'epoch-1',
        });
        return (yield* throttle.admit(member)).kind;
      }),
    ),
  );

const setCardApprovals: Question = async (resource, answers, steps) => {
  const issued = await issuedCredential(resource);
  return write(resource, (context) =>
    setAgentCardApprovals(context, {
      access: accessOf(resource, answers, steps),
      humanId: member,
      credentialId: issued,
      request: { kind: 'off' },
      expectedVersion: 0,
      clock: { kind: 'trusted', nowMilliseconds: wallClock },
      recordedAt,
      appendAudit: () => undefined,
    }),
  );
};

const askProposerCredential: Question = async (resource, answers, steps) => {
  const issued = await issuedCredential(resource);
  return write(resource, (context) =>
    proposerCredentialCurrent(context, {
      access: accessOf(resource, answers, steps),
      credentialId: issued,
      revocationVersion: 1,
      nowMilliseconds: wallClock,
    }),
  );
};

const decideOwner: Question = (resource, answers, steps) =>
  write(resource, (context) => {
    recordFixtureOwner(context, { access: accessOf(resource), ownerId: member });
    return decideAsOwner(context, {
      access: accessOf(resource, answers, steps),
      ...ownerGrant(member, 'fixture.grant'),
    });
  });

const readFirstHuman: Question = (resource, answers, steps) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(identityOver(resource, answers, steps), (owner) => owner.readFirstHuman()),
    ),
  );

const verifySecret: Question = async (resource, answers, steps) => {
  await enrolledPassphrase(resource);
  return Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(identityOver(resource, answers, steps), (owner) =>
        owner.verifyPassphrase({ humanId: member, secret }),
      ),
    ),
  );
};

const kindOf = (cause: unknown) =>
  attemptRead(() => {
    throw cause;
  }).kind;

const damagedBeside: readonly {
  readonly question: string;
  readonly ask: Question;
  readonly read: string;
  readonly settledBy: StoredColumns;
  readonly damaged: string;
}[] = [
  {
    question: 'a passphrase guess during the cooldown',
    ask: admitGuess,
    read: cooldown,
    settledBy: { not_before_milliseconds: wallClock + 60_000 },
    damaged: 'admission_version',
  },
  {
    question: 'card approvals of a revoked credential',
    ask: setCardApprovals,
    read: cardCredential,
    settledBy: { revoked_at: recordedAt },
    damaged: 'expires_at',
  },
  {
    question: 'a proposal by a revoked credential',
    ask: askProposerCredential,
    read: proposerCredential,
    settledBy: { revoked_at: recordedAt },
    damaged: 'revocation_version',
  },
  {
    question: 'a proposal by a credential of another version',
    ask: askProposerCredential,
    read: proposerCredential,
    settledBy: { revocation_version: 2 },
    damaged: 'expires_at',
  },
  {
    question: 'an owner decision by an inactive user',
    ask: decideOwner,
    read: memberAuthority,
    settledBy: { authority_state: 'inactive' },
    damaged: 'authority_epoch',
  },
  {
    question: 'the first user of a closed workspace',
    ask: readFirstHuman,
    read: firstWorkspace,
    settledBy: { state: 'closed' },
    damaged: 'id',
  },
  {
    question: 'a passphrase that was replaced while it was checked',
    ask: verifySecret,
    read: authenticator,
    settledBy: { credential_version: 9 },
    damaged: 'revocation_version',
  },
  {
    question: 'a passphrase that was revoked while it was checked',
    ask: verifySecret,
    read: authenticator,
    settledBy: { revocation_version: 9 },
    damaged: 'authority_state',
  },
];

describe('a stored row with one damaged column', () => {
  it.each(damagedBeside)(
    'is damaged as a whole for $question, although another column would settle it',
    async ({ ask, read, settledBy, damaged }) => {
      const steps: ReadStep[] = [];
      const answer = withColumns({ ...settledBy, [damaged]: Buffer.from([0x80]) });
      const asked = await withStorage((resource) =>
        ask(resource, [[read, answer]], steps).then(
          (settled) => ({ settled }),
          (cause: unknown) => kindOf(cause),
        ),
      );
      expect(asked).toBe('unreadable');
      expect(columnsAsked(steps, read)).toContain(damaged);
    },
  );

  it('refuses card approvals of an expired credential without reading its scopes', async () => {
    const steps: ReadStep[] = [];
    const answer = withColumns({ expires_at: recordedAt, scopes_json: Buffer.from([0x80]) });
    expect(
      await withStorage((resource) =>
        setCardApprovals(resource, [[cardCredential, answer]], steps),
      ),
    ).toEqual({ kind: 'unknown_credential' });
  });
});
