import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Deferred, Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import { humanId } from '@stendar/control/identity';
import {
  IDENTITY_PERSISTENCE_DEFINITIONS,
  commitEnrollmentHuman,
  type IdentityPersistenceAccess,
} from '@stendar/control/identity/assembly';
import {
  CREDENTIAL_OS_ACCOUNT_PERSISTENCE_DEFINITIONS,
  CREDENTIAL_PERSISTENCE_DEFINITIONS,
  CREDENTIAL_REPLACEMENT_PERSISTENCE_DEFINITION,
  CREDENTIAL_SECRET_PREFIX,
  ListedCredentialSchema,
  ListedCredentialsSchema,
  ListedPrincipalSchema,
  ListedPrincipalsSchema,
  activeCredentialsWithTerms,
  closedCredentialScopes,
  applyAcceptedCredentialChange,
  createCredentialOwner,
  credentialId,
  decisionReference,
  principalId,
  revokeCredential,
  type CredentialId,
  type CredentialOwner,
  type CredentialRevoker,
  type CredentialVerification,
  type RevealedCredentialSecret,
} from '@stendar/control/identity/credentials/assembly';
import { CONTROL_CHANGE_SAME_TERMS_LIMIT } from '@stendar/control/authority/control-changes';
import { StoredRows, type TransactionContext } from '@stendar/control/resources';
import { openSqliteTestDatabase, type SqliteTestDatabase } from './support/sqlite-test-database.js';
import { columnsOf } from './support/stored-columns.js';

const directories: string[] = [];
const issuedAt = '2026-09-24T00:00:00.000Z';
const dayMilliseconds = 24 * 60 * 60 * 1000;
const assembledScopes = ['audit.read', 'identity.read'] as const;
const humanReader = { kind: 'human' as const, humanId: humanId('human-1') };

const iso = (milliseconds: number): string => new Date(milliseconds).toISOString();

const withCredentials = async <A>(
  run: (input: {
    readonly resource: SqliteTestDatabase;
    readonly owner: CredentialOwner;
    readonly access: IdentityPersistenceAccess;
    readonly databasePath: string;
    readonly comparisons: () => number;
  }) => Promise<A>,
): Promise<A> => {
  const directory = mkdtempSync(join(tmpdir(), 'stendar-credentials-'));
  directories.push(directory);
  const databasePath = join(directory, 'product.sqlite');
  let comparisons = 0;
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const resource = yield* openSqliteTestDatabase(databasePath);
        const access = {
          queryRows: (context: TransactionContext, sql: string, parameters?: readonly unknown[]) =>
            resource.readTransaction(context).queryRows(sql, parameters),
          execute: (context: TransactionContext, sql: string, parameters?: readonly unknown[]) =>
            resource.writeTransaction(context).execute(sql, parameters),
        };
        yield* resource.write((context) =>
          Effect.sync(() => {
            for (const definition of [
              ...IDENTITY_PERSISTENCE_DEFINITIONS,
              ...CREDENTIAL_PERSISTENCE_DEFINITIONS,
              ...CREDENTIAL_OS_ACCOUNT_PERSISTENCE_DEFINITIONS,
              CREDENTIAL_REPLACEMENT_PERSISTENCE_DEFINITION,
            ]) {
              resource.writeTransaction(context).execute(definition.createStatement);
            }
            commitEnrollmentHuman(context, {
              access,
              human: {
                id: humanId('human-1'),
                displayName: 'Avery',
                createdAt: issuedAt,
              },
            });
          }),
        );
        const owner = createCredentialOwner({
          access,
          scopes: assembledScopes,
          compareDigests: (left, right) => {
            comparisons += 1;
            return left.byteLength === right.byteLength && timingSafeEqual(left, right);
          },
        });
        return yield* Effect.promise(() =>
          run({ resource, owner, access, databasePath, comparisons: () => comparisons }),
        );
      }),
    ),
  );
};

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

const issueInput = {
  kind: 'agent' as const,
  displayName: 'Ledger agent',
  decidingHumanId: humanId('human-1'),
  decisionReference: decisionReference('decision-1'),
  scopes: ['identity.read'] as readonly string[],
  issuedAt,
};

const write = <A>(
  resource: SqliteTestDatabase,
  operation: (context: TransactionContext) => A,
): Promise<A> =>
  Effect.runPromise(resource.write((context) => Effect.sync(() => operation(context))));

const read = <A>(
  resource: SqliteTestDatabase,
  operation: (context: TransactionContext) => A,
): Promise<A> =>
  Effect.runPromise(resource.read((context) => Effect.sync(() => operation(context))));

const revealRaw = (secret: string, id: string): Buffer => {
  const prefix = `${CREDENTIAL_SECRET_PREFIX}${id}_`;
  expect(secret.startsWith(prefix)).toBe(true);
  const raw = Buffer.from(secret.slice(prefix.length), 'base64url');
  expect(raw).toHaveLength(32);
  return raw;
};

const credentialSecretBytes = (
  secret: string,
  id: string,
): { readonly formatted: Buffer; readonly raw: Buffer } => {
  const prefix = `${CREDENTIAL_SECRET_PREFIX}${id}_`;
  if (!secret.startsWith(prefix)) {
    throw new Error('credential secret does not match its id');
  }
  const suffix = secret.slice(prefix.length);
  const raw = Buffer.from(suffix, 'base64url');
  if (raw.byteLength !== 32 || raw.toString('base64url') !== suffix) {
    throw new Error('credential secret is not 32 raw bytes');
  }
  return { formatted: Buffer.from(secret), raw };
};

const databaseContainsCredentialSecret = (
  files: readonly Buffer[],
  secret: string,
  id: string,
): boolean => {
  const material = credentialSecretBytes(secret, id);
  return files.some((file) => file.includes(material.formatted) || file.includes(material.raw));
};

describe('identity non-human credentials', () => {
  it('returns a credential secret once and stores only its SHA-256 verifier', async () => {
    await withCredentials(async ({ resource, owner }) => {
      const issued = await write(resource, (context) => owner.issueCredential(context, issueInput));
      expect(issued.kind).toBe('issued');
      if (issued.kind !== 'issued') return;
      const secret = issued.secret.reveal();
      expect(() => issued.secret.reveal()).toThrow('credential secret was already revealed');
      expect(secret).toMatch(/\bstendar_credential_[A-Za-z0-9_-]{8,}\b/u);
      const raw = revealRaw(secret, issued.credential.id);
      const verifier = await read(resource, (context) =>
        columnsOf(
          resource
            .readTransaction(context)
            .queryRows('SELECT verifier FROM stendar_identity_credentials WHERE id = ?', [
              issued.credential.id,
            ]),
        ),
      );
      expect(
        Buffer.compare(verifier[0]?.verifier as Buffer, createHash('sha256').update(raw).digest()),
      ).toBe(0);
      const listed = await read(resource, (context) => owner.listCredentials(context, humanReader));
      expect(listed.credentials).toEqual([issued.credential]);
      expect(JSON.stringify(listed)).not.toContain(secret);
      expect(JSON.stringify(issued.credential)).not.toContain('verifier');
    });
  });

  it('verifies the issued secret and rejects unknown, wrong, expired, and revoked credentials on one path', async () => {
    await withCredentials(async ({ resource, owner, comparisons }) => {
      const issued = await write(resource, (context) =>
        owner.issueCredential(context, {
          ...issueInput,
          expiresAt: iso(Date.parse(issuedAt) + dayMilliseconds),
        }),
      );
      if (issued.kind !== 'issued') throw new Error('expected issuance');
      const secret = issued.secret.reveal();
      const raw = revealRaw(secret, issued.credential.id);
      const wrongRaw = Buffer.from(raw);
      wrongRaw[0] = wrongRaw[0] === 0 ? 1 : 0;
      const wrong = `${CREDENTIAL_SECRET_PREFIX}${issued.credential.id}_${wrongRaw.toString('base64url')}`;
      const unknown = `${CREDENTIAL_SECRET_PREFIX}${credentialId(`ncr_${'ab'.repeat(16)}`)}_${randomBytes(32).toString('base64url')}`;
      const successes: CredentialVerification[] = [];
      const failures: CredentialVerification[] = [];
      successes.push(
        await read(resource, (context) =>
          owner.verifyCredential(context, { secret, now: issuedAt }),
        ),
      );
      for (const candidate of [unknown, wrong, 'not-a-credential', '']) {
        failures.push(
          await read(resource, (context) =>
            owner.verifyCredential(context, { secret: candidate, now: issuedAt }),
          ),
        );
      }
      failures.push(
        await read(resource, (context) =>
          owner.verifyCredential(context, {
            secret,
            now: iso(Date.parse(issuedAt) + dayMilliseconds),
          }),
        ),
      );
      await write(resource, (context) =>
        owner.revokeCredential(context, {
          credentialId: credentialId(issued.credential.id),
          actor: humanReader,
          reason: { kind: 'cut-off' },
          revokedAt: issuedAt,
        }),
      );
      failures.push(
        await read(resource, (context) =>
          owner.verifyCredential(context, { secret, now: issuedAt }),
        ),
      );
      expect(successes).toEqual([
        {
          kind: 'verified',
          principalId: issued.principal.id,
          principalKind: 'agent',
          credentialId: issued.credential.id,
          expiresAt: issued.credential.expiresAt,
          revocationVersion: 1,
          workspaceId: 'default',
          scopes: ['identity.read'],
        },
      ]);
      expect(failures).toEqual(failures.map(() => ({ kind: 'rejected' })));
      expect(comparisons()).toBe(1 + failures.length);
    });
  });

  it('rejects a scope outside the assembled closed set at issue and scope change', async () => {
    await withCredentials(async ({ resource, owner }) => {
      expect(
        await write(resource, (context) =>
          owner.issueCredential(context, { ...issueInput, scopes: ['books.read'] }),
        ),
      ).toEqual({ kind: 'rejected', reason: 'scope' });
      expect(
        await write(resource, (context) =>
          owner.issueCredential(context, {
            ...issueInput,
            scopes: ['identity.read', 'identity.read'],
          }),
        ),
      ).toEqual({ kind: 'rejected', reason: 'scope' });
      const issued = await write(resource, (context) => owner.issueCredential(context, issueInput));
      if (issued.kind !== 'issued') throw new Error('expected issuance');
      expect(
        await write(resource, (context) =>
          owner.changeCredentialScopes(context, {
            credentialId: credentialId(issued.credential.id),
            scopes: ['books.read'],
          }),
        ),
      ).toEqual({ kind: 'rejected', reason: 'scope' });
      expect(
        await write(resource, (context) =>
          owner.changeCredentialScopes(context, {
            credentialId: credentialId(issued.credential.id),
            scopes: ['audit.read', 'identity.read'],
          }),
        ),
      ).toMatchObject({ kind: 'changed', credential: { scopes: ['audit.read', 'identity.read'] } });
      expect(
        await read(resource, (context) => owner.listPrincipals(context, humanReader)),
      ).toMatchObject({
        principals: [{ id: issued.principal.id }],
      });
    });
  });

  it('derives the closed scope set from the scopes registered operation contracts declare', () => {
    expect(
      closedCredentialScopes([
        { access: { requiredScopes: ['identity.read', 'audit.read'] } },
        { access: { requiredScopes: ['audit.read'] } },
      ]),
    ).toEqual(['audit.read', 'identity.read']);
    expect(closedCredentialScopes([])).toEqual([]);
    expect(() =>
      createCredentialOwner({
        access: { queryRows: () => new StoredRows([]), execute: () => undefined },
        scopes: ['audit.read', 'audit.read'],
      }),
    ).toThrow('assembled credential scopes must be unique');
    expect(() =>
      createCredentialOwner({
        access: { queryRows: () => new StoredRows([]), execute: () => undefined },
        scopes: ['Not A Scope'],
      }),
    ).toThrow('assembled credential scope is outside the operation scope grammar');
  });

  it('rejects an expiry in the past or beyond 365 days and defaults a missing expiry to 90 days', async () => {
    await withCredentials(async ({ resource, owner }) => {
      const issuedMs = Date.parse(issuedAt);
      expect(
        await write(resource, (context) =>
          owner.issueCredential(context, { ...issueInput, expiresAt: issuedAt }),
        ),
      ).toEqual({ kind: 'rejected', reason: 'expiry' });
      expect(
        await write(resource, (context) =>
          owner.issueCredential(context, {
            ...issueInput,
            expiresAt: iso(issuedMs - dayMilliseconds),
          }),
        ),
      ).toEqual({ kind: 'rejected', reason: 'expiry' });
      expect(
        await write(resource, (context) =>
          owner.issueCredential(context, {
            ...issueInput,
            expiresAt: iso(issuedMs + 365 * dayMilliseconds + 1),
          }),
        ),
      ).toEqual({ kind: 'rejected', reason: 'expiry' });
      const maximum = await write(resource, (context) =>
        owner.issueCredential(context, {
          ...issueInput,
          displayName: 'Year agent',
          expiresAt: iso(issuedMs + 365 * dayMilliseconds),
        }),
      );
      expect(maximum).toMatchObject({
        kind: 'issued',
        credential: { expiresAt: iso(issuedMs + 365 * dayMilliseconds) },
      });
      const omitted = await write(resource, (context) =>
        owner.issueCredential(context, { ...issueInput, displayName: 'Default agent' }),
      );
      expect(omitted).toMatchObject({
        kind: 'issued',
        credential: { expiresAt: iso(issuedMs + 90 * dayMilliseconds) },
      });
      if (maximum.kind !== 'issued') return;
      const secret = maximum.secret.reveal();
      expect(
        await read(resource, (context) =>
          owner.verifyCredential(context, {
            secret,
            now: iso(issuedMs + 365 * dayMilliseconds - 1),
          }),
        ),
      ).toMatchObject({ kind: 'verified' });
      expect(
        await read(resource, (context) =>
          owner.verifyCredential(context, {
            secret,
            now: iso(issuedMs + 365 * dayMilliseconds),
          }),
        ),
      ).toEqual({ kind: 'rejected' });
    });
  });

  it('attributes the principal to the deciding human and decision reference', async () => {
    await withCredentials(async ({ resource, owner }) => {
      expect(
        await write(resource, (context) =>
          owner.issueCredential(context, {
            ...issueInput,
            decidingHumanId: humanId('human-missing'),
          }),
        ),
      ).toEqual({ kind: 'rejected', reason: 'human' });
      expect(
        await write(resource, (context) =>
          owner.issueCredential(context, { ...issueInput, displayName: '' }),
        ),
      ).toEqual({ kind: 'rejected', reason: 'display-name' });
      expect(
        await write(resource, (context) =>
          owner.issueCredential(context, {
            ...issueInput,
            kind: 'person' as 'agent',
          }),
        ),
      ).toEqual({ kind: 'rejected', reason: 'principal-kind' });
      const issued = await write(resource, (context) => owner.issueCredential(context, issueInput));
      if (issued.kind !== 'issued') throw new Error('expected issuance');
      const listed = await read(resource, (context) => owner.listPrincipals(context, humanReader));
      expect(ListedPrincipalsSchema.parse(listed)).toEqual({
        kind: 'principals',
        principals: [
          {
            id: issued.principal.id,
            kind: 'agent',
            displayName: 'Ledger agent',
            decidingHumanId: 'human-1',
            decisionReference: 'decision-1',
            createdAt: issuedAt,
            revocationVersion: 1,
          },
        ],
      });
      expect(
        ListedPrincipalSchema.safeParse({ ...listed.principals[0], verifier: 'hash' }).success,
      ).toBe(false);
    });
  });

  it('increments the revocation version so the next verify fails', async () => {
    await withCredentials(async ({ resource, owner }) => {
      const issued = await write(resource, (context) => owner.issueCredential(context, issueInput));
      if (issued.kind !== 'issued') throw new Error('expected issuance');
      const secret = issued.secret.reveal();
      const revoked = await write(resource, (context) =>
        owner.revokeCredential(context, {
          credentialId: credentialId(issued.credential.id),
          actor: humanReader,
          reason: { kind: 'cut-off' },
          revokedAt: issuedAt,
        }),
      );
      expect(revoked).toEqual({
        kind: 'revoked',
        credentialId: issued.credential.id,
        revocationVersion: 2,
        replacedBy: null,
      });
      expect(
        await write(resource, (context) =>
          owner.revokeCredential(context, {
            credentialId: credentialId(issued.credential.id),
            actor: humanReader,
            reason: { kind: 'cut-off' },
            revokedAt: iso(Date.parse(issuedAt) + dayMilliseconds),
          }),
        ),
      ).toEqual({
        kind: 'already-revoked',
        credentialId: issued.credential.id,
        revocationVersion: 2,
        replacedBy: null,
      });
      expect(
        await read(resource, (context) =>
          owner.verifyCredential(context, { secret, now: issuedAt }),
        ),
      ).toEqual({ kind: 'rejected' });
      expect(
        await write(resource, (context) =>
          owner.changeCredentialScopes(context, {
            credentialId: credentialId(issued.credential.id),
            scopes: ['audit.read'],
          }),
        ),
      ).toEqual({ kind: 'rejected', reason: 'revoked' });
    });
  });

  it('lets the credential principal revoke itself and rejects another principal', async () => {
    await withCredentials(async ({ resource, owner }) => {
      const first = await write(resource, (context) => owner.issueCredential(context, issueInput));
      const second = await write(resource, (context) =>
        owner.issueCredential(context, {
          ...issueInput,
          displayName: 'Other agent',
          kind: 'automation',
        }),
      );
      if (first.kind !== 'issued' || second.kind !== 'issued') throw new Error('expected issuance');
      expect(
        await write(resource, (context) =>
          owner.revokeCredential(context, {
            credentialId: credentialId(first.credential.id),
            actor: { kind: 'principal', principalId: principalId(second.principal.id) },
            reason: { kind: 'cut-off' },
            revokedAt: issuedAt,
          }),
        ),
      ).toEqual({ kind: 'rejected', reason: 'forbidden' });
      expect(
        await write(resource, (context) =>
          owner.revokeCredential(context, {
            credentialId: credentialId(`ncr_${'cd'.repeat(16)}`),
            actor: { kind: 'principal', principalId: principalId(second.principal.id) },
            reason: { kind: 'cut-off' },
            revokedAt: issuedAt,
          }),
        ),
      ).toEqual({ kind: 'rejected', reason: 'forbidden' });
      const secret = first.secret.reveal();
      expect(
        await read(resource, (context) =>
          owner.verifyCredential(context, { secret, now: issuedAt }),
        ),
      ).toMatchObject({ kind: 'verified' });
      expect(
        await write(resource, (context) =>
          owner.revokeCredential(context, {
            credentialId: credentialId(first.credential.id),
            actor: { kind: 'principal', principalId: principalId(first.principal.id) },
            reason: { kind: 'cut-off' },
            revokedAt: issuedAt,
          }),
        ),
      ).toEqual({
        kind: 'revoked',
        credentialId: first.credential.id,
        revocationVersion: 2,
        replacedBy: null,
      });
      expect(
        await read(resource, (context) =>
          owner.verifyCredential(context, { secret, now: issuedAt }),
        ),
      ).toEqual({ kind: 'rejected' });
    });
  });

  it('lists principals and credentials without verifier or secret fields', async () => {
    await withCredentials(async ({ resource, owner }) => {
      const first = await write(resource, (context) => owner.issueCredential(context, issueInput));
      const second = await write(resource, (context) =>
        owner.issueCredential(context, {
          ...issueInput,
          displayName: 'Automation',
          kind: 'automation',
        }),
      );
      if (first.kind !== 'issued' || second.kind !== 'issued') throw new Error('expected issuance');
      const humanCredentials = await read(resource, (context) =>
        owner.listCredentials(context, humanReader),
      );
      expect(ListedCredentialsSchema.parse(humanCredentials)).toEqual(humanCredentials);
      expect(
        ListedCredentialSchema.safeParse({ ...humanCredentials.credentials[0], verifier: 'hash' })
          .success,
      ).toBe(false);
      expect(
        ListedCredentialSchema.safeParse({
          ...humanCredentials.credentials[0],
          secret: 'stendar_credential_secret',
        }).success,
      ).toBe(false);
      const ownCredentials = await read(resource, (context) =>
        owner.listCredentials(context, {
          kind: 'principal',
          principalId: principalId(first.principal.id),
          credentialId: credentialId(first.credential.id),
        }),
      );
      expect(ownCredentials.credentials.map((credential) => credential.id)).toEqual([
        first.credential.id,
      ]);
      const ownPrincipals = await read(resource, (context) =>
        owner.listPrincipals(context, {
          kind: 'principal',
          principalId: principalId(first.principal.id),
          credentialId: credentialId(first.credential.id),
        }),
      );
      expect(ownPrincipals.principals.map((principal) => principal.id)).toEqual([
        first.principal.id,
      ]);
      expect(
        await read(resource, (context) =>
          owner.listCredentials(context, {
            kind: 'principal',
            principalId: principalId(first.principal.id),
            credentialId: credentialId(second.credential.id),
          }),
        ),
      ).toEqual({ kind: 'credentials', credentials: [] });
    });
  });

  it('keeps the OS account a credential was issued for and returns it on verify and list', async () => {
    await withCredentials(async ({ resource, owner }) => {
      const issued = await write(resource, (context) =>
        owner.issueCredential(context, {
          ...issueInput,
          osAccount: { uid: 1001, name: 'agent-one' },
        }),
      );
      if (issued.kind !== 'issued') throw new Error('expected issuance');
      await expect(
        read(resource, (context) =>
          owner.verifyCredential(context, { secret: issued.secret.reveal(), now: issuedAt }),
        ),
      ).resolves.toMatchObject({ kind: 'verified', osAccountUid: 1001 });
      const listed = await read(resource, (context) => owner.listCredentials(context, humanReader));
      expect(listed.credentials.map((credential) => credential.osAccount)).toEqual([
        { uid: 1001, name: 'agent-one' },
      ]);
    });
  });

  it('finds only the unrevoked, unexpired credentials with the same principal kind, name, OS account and scope set', async () => {
    await withCredentials(async ({ resource, owner, access }) => {
      const issue = async (
        overrides: Partial<Parameters<CredentialOwner['issueCredential']>[1]>,
      ) => {
        const issued = await write(resource, (context) =>
          owner.issueCredential(context, { ...issueInput, ...overrides }),
        );
        if (issued.kind !== 'issued') throw new Error('expected issuance');
        return issued.credential.id;
      };
      const matching = await issue({});
      const bound = await issue({ osAccount: { uid: 1001, name: 'agent-one' } });
      const revoked = await issue({});
      await write(resource, (context) =>
        owner.revokeCredential(context, {
          credentialId: credentialId(revoked),
          actor: humanReader,
          reason: { kind: 'cut-off' },
          revokedAt: issuedAt,
        }),
      );
      await issue({ expiresAt: iso(Date.parse(issuedAt) + dayMilliseconds) });
      const wider = await issue({ scopes: ['identity.read', 'audit.read'] });
      await issue({ displayName: 'Other agent' });
      await issue({ kind: 'automation' });
      const now = Date.parse(issuedAt) + 2 * dayMilliseconds;
      const found = (
        osAccount: { readonly uid: number; readonly name: string } | null,
        scopes: readonly string[] = ['identity.read'],
      ) =>
        read(resource, (context) =>
          activeCredentialsWithTerms(context, {
            access,
            principalKind: 'agent',
            displayName: 'Ledger agent',
            scopes,
            osAccount,
            now,
            limit: CONTROL_CHANGE_SAME_TERMS_LIMIT,
          }),
        );

      expect(await found(null)).toStrictEqual([matching]);
      expect(await found({ uid: 1001, name: 'agent-one' })).toStrictEqual([bound]);
      expect(await found(null, ['audit.read', 'identity.read'])).toStrictEqual([wider]);
      expect(await found(null, ['identity.read', 'audit.read'])).toStrictEqual([wider]);
    });
  });

  it('holds the active credentials it reports for one principal kind, name, OS account and scope set to the bound it is asked for', async () => {
    await withCredentials(async ({ resource, owner, access }) => {
      for (let index = 0; index <= CONTROL_CHANGE_SAME_TERMS_LIMIT; index += 1) {
        const issued = await write(resource, (context) =>
          owner.issueCredential(context, issueInput),
        );
        if (issued.kind !== 'issued') throw new Error('expected issuance');
      }

      const found = await read(resource, (context) =>
        activeCredentialsWithTerms(context, {
          access,
          principalKind: 'agent',
          displayName: 'Ledger agent',
          scopes: ['identity.read'],
          osAccount: null,
          now: Date.parse(issuedAt) + dayMilliseconds / 2,
          limit: CONTROL_CHANGE_SAME_TERMS_LIMIT,
        }),
      );

      expect(found.length).toBe(CONTROL_CHANGE_SAME_TERMS_LIMIT);
    });
  });

  it('refuses to bind a credential to root or to a malformed account name', async () => {
    await withCredentials(async ({ resource, owner }) => {
      for (const osAccount of [
        { uid: 0, name: 'root' },
        { uid: 1001, name: 'Agent One' },
      ]) {
        await expect(
          write(resource, (context) =>
            owner.issueCredential(context, { ...issueInput, osAccount }),
          ),
        ).resolves.toEqual({ kind: 'rejected', reason: 'os-account' });
      }
    });
  });

  it('rejects a credential whose stored scopes leave the closed set with the same verify failure', async () => {
    await withCredentials(async ({ resource, owner }) => {
      const issued = await write(resource, (context) => owner.issueCredential(context, issueInput));
      if (issued.kind !== 'issued') throw new Error('expected issuance');
      const secret = issued.secret.reveal();
      await write(resource, (context) =>
        resource
          .writeTransaction(context)
          .execute('UPDATE stendar_identity_credentials SET scopes_json = ? WHERE id = ?', [
            JSON.stringify(['books.read']),
            issued.credential.id,
          ]),
      );
      expect(
        await read(resource, (context) =>
          owner.verifyCredential(context, { secret, now: issuedAt }),
        ),
      ).toEqual({ kind: 'rejected' });
      expect(
        (await read(resource, (context) => owner.listCredentials(context, humanReader)))
          .credentials[0]?.scopes,
      ).toEqual(['books.read']);
    });
  });

  it('fails the accepted credential change closed when issue or revocation is rejected', async () => {
    await withCredentials(async ({ resource, owner }) => {
      const disclosure: { secret?: RevealedCredentialSecret } = {};
      await expect(
        write(resource, (context) =>
          applyAcceptedCredentialChange(context, {
            owner,
            disclosure,
            change: { kind: 'issue', request: { ...issueInput, scopes: ['books.read'] } },
          }),
        ),
      ).rejects.toThrow('credential change rejected: scope');
      expect(disclosure.secret).toBeUndefined();
      expect(
        await read(resource, (context) => owner.listCredentials(context, humanReader)),
      ).toEqual({
        kind: 'credentials',
        credentials: [],
      });
      await write(resource, (context) =>
        applyAcceptedCredentialChange(context, {
          owner,
          disclosure,
          change: { kind: 'issue', request: issueInput },
        }),
      );
      if (disclosure.secret === undefined) throw new Error('expected a revealed credential secret');
      const secret = disclosure.secret.reveal();
      expect(secret).toMatch(/\bstendar_credential_[A-Za-z0-9_-]{8,}\b/u);
      const listed = await read(resource, (context) => owner.listCredentials(context, humanReader));
      const credential = listed.credentials[0];
      if (credential === undefined) throw new Error('expected issued credential');
      await expect(
        write(resource, (context) =>
          revokeCredential(context, {
            owner,
            request: {
              credentialId: credentialId(credential.id),
              actor: { kind: 'principal', principalId: principalId(`nhp_${'ef'.repeat(16)}`) },
              reason: { kind: 'cut-off' },
              revokedAt: issuedAt,
            },
          }),
        ),
      ).rejects.toThrow('credential revocation rejected: forbidden');
      expect(
        await read(resource, (context) =>
          owner.verifyCredential(context, { secret, now: issuedAt }),
        ),
      ).toMatchObject({ kind: 'verified' });
    });
  });

  it('leaves no principal or credential when the coordinated transaction fails before commit', async () => {
    await withCredentials(async ({ resource, owner }) => {
      const failing = createCredentialOwner({
        scopes: assembledScopes,
        access: {
          queryRows: (context, sql, parameters) =>
            resource.readTransaction(context).queryRows(sql, parameters),
          execute: (context, sql, parameters) => {
            if (sql.includes('INSERT INTO stendar_identity_credentials')) {
              throw new Error('credential insert failed');
            }
            resource.writeTransaction(context).execute(sql, parameters);
          },
        },
      });
      await expect(
        write(resource, (context) => failing.issueCredential(context, issueInput)),
      ).rejects.toThrow('credential insert failed');
      expect(await read(resource, (context) => owner.listPrincipals(context, humanReader))).toEqual(
        {
          kind: 'principals',
          principals: [],
        },
      );
      expect(
        await read(resource, (context) => owner.listCredentials(context, humanReader)),
      ).toEqual({
        kind: 'credentials',
        credentials: [],
      });
    });
  });

  it('drops an uncommitted credential when the owning database scope is released abruptly', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'stendar-credentials-abrupt-'));
    directories.push(directory);
    const databasePath = join(directory, 'product.sqlite');
    const ready = Deferred.makeUnsafe<void>();
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const resource = yield* openSqliteTestDatabase(databasePath);
          const access = {
            queryRows: (
              context: TransactionContext,
              sql: string,
              parameters?: readonly unknown[],
            ) => resource.readTransaction(context).queryRows(sql, parameters),
            execute: (context: TransactionContext, sql: string, parameters?: readonly unknown[]) =>
              resource.writeTransaction(context).execute(sql, parameters),
          };
          yield* resource.write((context) =>
            Effect.sync(() => {
              for (const definition of [
                ...IDENTITY_PERSISTENCE_DEFINITIONS,
                ...CREDENTIAL_PERSISTENCE_DEFINITIONS,
                ...CREDENTIAL_OS_ACCOUNT_PERSISTENCE_DEFINITIONS,
                CREDENTIAL_REPLACEMENT_PERSISTENCE_DEFINITION,
              ]) {
                access.execute(context, definition.createStatement);
              }
              commitEnrollmentHuman(context, {
                access,
                human: { id: humanId('human-1'), displayName: 'Avery', createdAt: issuedAt },
              });
            }),
          );
          const owner = createCredentialOwner({ access, scopes: assembledScopes });
          yield* Effect.forkChild(
            resource.write((context) =>
              Effect.gen(function* () {
                const issued = owner.issueCredential(context, issueInput);
                expect(issued.kind).toBe('issued');
                yield* Deferred.succeed(ready, undefined);
                yield* Effect.never;
              }),
            ),
          );
          yield* Deferred.await(ready);
        }),
      ),
    );
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const resource = yield* openSqliteTestDatabase(databasePath);
          const owner = createCredentialOwner({
            access: {
              queryRows: (context, sql, parameters) =>
                resource.readTransaction(context).queryRows(sql, parameters),
              execute: (context, sql, parameters) =>
                resource.writeTransaction(context).execute(sql, parameters),
            },
            scopes: assembledScopes,
          });
          expect(
            yield* resource.read((context) =>
              Effect.sync(() => owner.listCredentials(context, humanReader)),
            ),
          ).toEqual({ kind: 'credentials', credentials: [] });
        }),
      ),
    );
  });

  it('revokes a credential once when two revocations contend', async () => {
    await withCredentials(async ({ resource, owner }) => {
      const issued = await write(resource, (context) => owner.issueCredential(context, issueInput));
      if (issued.kind !== 'issued') throw new Error('expected issuance');
      const results = await Effect.runPromise(
        Effect.all(
          [
            resource.write((context) =>
              Effect.sync(() =>
                owner.revokeCredential(context, {
                  credentialId: credentialId(issued.credential.id),
                  actor: humanReader,
                  reason: { kind: 'cut-off' },
                  revokedAt: issuedAt,
                }),
              ),
            ),
            resource.write((context) =>
              Effect.sync(() =>
                owner.revokeCredential(context, {
                  credentialId: credentialId(issued.credential.id),
                  actor: { kind: 'principal', principalId: principalId(issued.principal.id) },
                  reason: { kind: 'cut-off' },
                  revokedAt: issuedAt,
                }),
              ),
            ),
          ],
          { concurrency: 2 },
        ),
      );
      expect([...results].sort((left, right) => left.kind.localeCompare(right.kind))).toEqual([
        {
          kind: 'already-revoked',
          credentialId: issued.credential.id,
          revocationVersion: 2,
          replacedBy: null,
        },
        {
          kind: 'revoked',
          credentialId: issued.credential.id,
          revocationVersion: 2,
          replacedBy: null,
        },
      ]);
    });
  });

  describe('revoking a credential that another one replaces', () => {
    type CredentialFixture = Parameters<Parameters<typeof withCredentials>[0]>[0];
    const account = { osAccount: { uid: 1001, name: 'agent-one' } };
    const issue = async (
      { resource, owner }: CredentialFixture,
      overrides: Partial<Parameters<CredentialFixture['owner']['issueCredential']>[1]> = {},
    ) => {
      const issued = await write(resource, (context) =>
        owner.issueCredential(context, { ...issueInput, ...overrides }),
      );
      if (issued.kind !== 'issued') throw new Error('expected issuance');
      return {
        credential: credentialId(issued.credential.id),
        principal: principalId(issued.principal.id),
      };
    };
    const revoke = (
      { resource, owner }: CredentialFixture,
      request: {
        readonly credential: CredentialId;
        readonly by?: CredentialId;
        readonly actor?: CredentialRevoker;
      },
    ) =>
      write(resource, (context) =>
        owner.revokeCredential(context, {
          credentialId: request.credential,
          actor: request.actor ?? humanReader,
          reason:
            request.by === undefined ? { kind: 'cut-off' } : { kind: 'replaced', by: request.by },
          revokedAt: issuedAt,
        }),
      );

    it('records the replacement', async () => {
      await withCredentials(async (fixture) => {
        const old = await issue(fixture);
        const renewed = await issue(fixture);

        expect(
          await revoke(fixture, { credential: old.credential, by: renewed.credential }),
        ).toEqual({
          kind: 'revoked',
          credentialId: old.credential,
          revocationVersion: 2,
          replacedBy: renewed.credential,
        });
      });
    });

    it('lists which credential replaced a revoked one, and none for a cut-off', async () => {
      await withCredentials(async (fixture) => {
        const old = await issue(fixture);
        const renewed = await issue(fixture);
        const cutOff = await issue(fixture);
        await revoke(fixture, { credential: old.credential, by: renewed.credential });
        await revoke(fixture, { credential: cutOff.credential });

        const { credentials } = await read(fixture.resource, (context) =>
          fixture.owner.listCredentials(context, humanReader),
        );

        expect(
          new Map(credentials.map(({ id, revoked, replacedBy }) => [id, { revoked, replacedBy }])),
        ).toEqual(
          new Map([
            [old.credential, { revoked: true, replacedBy: renewed.credential }],
            [renewed.credential, { revoked: false, replacedBy: null }],
            [cutOff.credential, { revoked: true, replacedBy: null }],
          ]),
        );
      });
    });

    it.each([
      {
        named: 'the credential itself',
        replacement: async (_fixture: CredentialFixture, old: CredentialId) => old,
      },
      {
        named: 'a credential that does not exist',
        replacement: async () => credentialId(`ncr_${'cd'.repeat(16)}`),
      },
      {
        named: 'a credential that is revoked already',
        replacement: async (fixture: CredentialFixture) => {
          const { credential } = await issue(fixture, account);
          await revoke(fixture, { credential });
          return credential;
        },
      },
      {
        named: 'the credential of another agent',
        replacement: async (fixture: CredentialFixture) =>
          (await issue(fixture, { ...account, displayName: 'Other agent' })).credential,
      },
      {
        named: 'the credential of an automation with the same name',
        replacement: async (fixture: CredentialFixture) =>
          (await issue(fixture, { ...account, kind: 'automation' })).credential,
      },
      {
        named: 'the credential of an agent with the same name under another OS account',
        replacement: async (fixture: CredentialFixture) =>
          (await issue(fixture, { osAccount: { uid: 1002, name: 'agent-two' } })).credential,
      },
    ])(
      'revokes the credential as a cut-off when the named replacement is $named',
      async ({ replacement }) => {
        await withCredentials(async (fixture) => {
          const old = await issue(fixture, account);
          const by = await replacement(fixture, old.credential);

          expect(await revoke(fixture, { credential: old.credential, by })).toEqual({
            kind: 'revoked',
            credentialId: old.credential,
            revocationVersion: 2,
            replacedBy: null,
          });
        });
      },
    );

    it('counts as a cut-off when the caller may revoke only the replaced credential', async () => {
      await withCredentials(async (fixture) => {
        const old = await issue(fixture);
        const renewed = await issue(fixture);

        expect(
          await revoke(fixture, {
            credential: old.credential,
            by: renewed.credential,
            actor: { kind: 'principal', principalId: old.principal },
          }),
        ).toMatchObject({ kind: 'revoked', replacedBy: null });
      });
    });

    it('drops the replacement when the replaced credential is cut off afterwards', async () => {
      await withCredentials(async (fixture) => {
        const old = await issue(fixture);
        const renewed = await issue(fixture);
        await revoke(fixture, { credential: old.credential, by: renewed.credential });

        const cutOff = {
          credentialId: old.credential,
          revocationVersion: 3,
          replacedBy: null,
        };
        expect(await revoke(fixture, { credential: old.credential })).toEqual({
          kind: 'revoked',
          ...cutOff,
        });
        expect(await revoke(fixture, { credential: old.credential })).toEqual({
          kind: 'already-revoked',
          ...cutOff,
        });
      });
    });

    it('never turns a cut-off into a renewal, nor one renewal into another', async () => {
      await withCredentials(async (fixture) => {
        const cutOff = await issue(fixture);
        const replaced = await issue(fixture);
        const renewed = await issue(fixture);
        const later = await issue(fixture);
        await revoke(fixture, { credential: cutOff.credential });
        await revoke(fixture, { credential: replaced.credential, by: renewed.credential });

        expect(
          await revoke(fixture, { credential: cutOff.credential, by: renewed.credential }),
        ).toMatchObject({ kind: 'already-revoked', replacedBy: null });
        expect(
          await revoke(fixture, { credential: replaced.credential, by: later.credential }),
        ).toMatchObject({ kind: 'already-revoked', replacedBy: renewed.credential });
      });
    });
  });

  it('the database-file scan these tests use finds the full credential secret and ignores the bytes after its last underscore', () => {
    const id = `ncr_${'0123456789abcdef'.repeat(2)}`;
    const zeroPage = Buffer.alloc(4096);
    const zeroBytesBeforeTail = Buffer.alloc(30);
    for (const { tail, suffix, raw } of [
      {
        tail: '0-byte',
        suffix: `${'A'.repeat(41)}_A`,
        raw: Buffer.concat([zeroBytesBeforeTail, Buffer.from([0x03, 0xf0])]),
      },
      {
        tail: '1-byte',
        suffix: `${'A'.repeat(40)}_AA`,
        raw: Buffer.concat([zeroBytesBeforeTail, Buffer.from([0xfc, 0x00])]),
      },
    ]) {
      const secret = `${CREDENTIAL_SECRET_PREFIX}${id}_${suffix}`;
      expect(
        databaseContainsCredentialSecret([zeroPage], secret, id),
        `zero page, ${tail} tail`,
      ).toBe(false);
      expect(
        databaseContainsCredentialSecret([Buffer.concat([zeroPage, raw, zeroPage])], secret, id),
        `raw secret, ${tail} tail`,
      ).toBe(true);
      expect(
        databaseContainsCredentialSecret(
          [Buffer.concat([zeroPage, Buffer.from(secret), zeroPage])],
          secret,
          id,
        ),
        `formatted secret, ${tail} tail`,
      ).toBe(true);
    }
  });

  it('keeps a committed credential after the connection is released and omits the secret from the database file', async () => {
    const retained = await withCredentials(async ({ resource, owner, databasePath }) => {
      const issued = await write(resource, (context) => owner.issueCredential(context, issueInput));
      if (issued.kind !== 'issued') throw new Error('expected issuance');
      const secret = issued.secret.reveal();
      await Effect.runPromise(resource.checkpoint());
      return {
        databasePath,
        secret,
        credentialId: issued.credential.id,
        directory: join(databasePath, '..'),
      };
    });
    const directory = join(retained.databasePath, '..');
    const files = readdirSync(directory).map((name) => readFileSync(join(directory, name)));
    expect(databaseContainsCredentialSecret(files, retained.secret, retained.credentialId)).toBe(
      false,
    );
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const resource = yield* openSqliteTestDatabase(retained.databasePath);
          const owner = createCredentialOwner({
            access: {
              queryRows: (context, sql, parameters) =>
                resource.readTransaction(context).queryRows(sql, parameters),
              execute: (context, sql, parameters) =>
                resource.writeTransaction(context).execute(sql, parameters),
            },
            scopes: assembledScopes,
          });
          const listed = yield* resource.read((context) =>
            Effect.sync(() => owner.listCredentials(context, humanReader)),
          );
          expect(listed.credentials.map((credential) => credential.id)).toEqual([
            retained.credentialId,
          ]);
        }),
      ),
    );
  });
});
