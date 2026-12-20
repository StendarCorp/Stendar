import { afterEach, describe, expect, it } from 'vitest';
import { appendAuditRecord, makeAuditPersistence } from '@stendar/control/audit/assembly';
import {
  HumanSessionPrincipalContextSchema,
  NonHumanCredentialPrincipalContextSchema,
} from '@stendar/control/contracts/domain-envelopes';
import { OwnerGrantWithdrawn } from '@stendar/control/identity/owner/assembly';
import {
  createCredentialAssociation,
  listOwnerCredentialAssociations,
  resolveOwnerRepresentation,
  restrictCredentialAssociation,
  revokeOwnerCredentialAssociation,
} from '@stendar/control/identity/owner/credential-association-programs';
import { CREDENTIAL_ASSOCIATION_PERSISTENCE_DEFINITIONS } from '@stendar/control/identity/owner/credential-associations';
import type { TransactionContext } from '@stendar/control/resources';
import {
  enrolledHuman,
  financialStart,
  removeFinancialDatabases,
  withFinancialDatabase,
  type FinancialHarness,
} from './support/coordination-financial-harness.js';

afterEach(removeFinancialDatabases);

const iso = (milliseconds: number) => new Date(milliseconds).toISOString();
const minute = 60_000;
const day = 24 * 60 * minute;
const now = { milliseconds: financialStart, recordedAt: iso(financialStart) };
const ownerView = [
  { operationId: 'action.list', requiredScopes: ['action:read'] },
  { operationId: 'audit.read', requiredScopes: ['audit:read'] },
];

const ownerSession = (authenticatedAt = financialStart - minute) =>
  HumanSessionPrincipalContextSchema.parse({
    kind: 'human-session',
    humanId: String(enrolledHuman),
    authenticator: { methodClass: 'secret-knowledge', strength: 'single-factor' },
    runtimeInstanceId: 'runtime-associations',
    sessionId: 'session-associations',
    authenticatedAt: iso(authenticatedAt),
    authorityEpoch: 1,
    workspaceId: 'default',
    scopes: [],
  });

const grantFor = (operationId: string, principal = ownerSession()) => ({
  principal,
  operationId,
  inputDigest: 'a'.repeat(64),
});

const agentPrincipal = (credentialId: string, scopes: readonly string[], revocationVersion = 1) =>
  NonHumanCredentialPrincipalContextSchema.parse({
    kind: 'non-human-credential',
    principalId: `principal-${credentialId}`,
    principalKind: 'agent',
    credentialId,
    expiresAt: iso(financialStart + 30 * day),
    revocationVersion,
    workspaceId: 'default',
    scopes,
  });

const seedCredential = (
  harness: FinancialHarness,
  credentialId: string,
  options: {
    readonly kind?: 'agent' | 'automation';
    readonly scopes?: readonly string[];
    readonly expiresAt?: number;
  } = {},
) =>
  harness.write((context) => {
    harness.access.execute(
      context,
      "INSERT INTO stendar_identity_non_human_principals (id, kind, display_name, deciding_human_id, decision_reference, created_at, revocation_version, workspace_id) VALUES (?, ?, 'Agent', ?, 'decision-seeded', ?, 1, 'default')",
      [`principal-${credentialId}`, options.kind ?? 'agent', enrolledHuman, iso(financialStart)],
    );
    harness.access.execute(
      context,
      'INSERT INTO stendar_identity_credentials (id, principal_id, verifier, scopes_json, expires_at, issued_at, revocation_version, revoked_at) VALUES (?, ?, zeroblob(32), ?, ?, ?, 1, NULL)',
      [
        credentialId,
        `principal-${credentialId}`,
        JSON.stringify(options.scopes ?? ['action:read', 'audit:read', 'action:propose']),
        iso(options.expiresAt ?? financialStart + 30 * day),
        iso(financialStart - day),
      ],
    );
  });

const withAssociations = (run: (harness: FinancialHarness) => Promise<void>) =>
  withFinancialDatabase(async (harness) => {
    await harness.write((context) => {
      for (const definition of CREDENTIAL_ASSOCIATION_PERSISTENCE_DEFINITIONS) {
        harness.access.execute(context, definition.createStatement);
      }
    });
    await run(harness);
  });

const appendAuditFor =
  (harness: FinancialHarness) =>
  (context: TransactionContext, record: Parameters<typeof appendAuditRecord>[1]['record']) => {
    appendAuditRecord(context, {
      persistence: makeAuditPersistence({ resource: harness.resource, access: harness.access }),
      record,
    });
  };

const create = (
  harness: FinancialHarness,
  input: {
    readonly credentialId: string;
    readonly scopes: readonly string[];
    readonly expiresAt?: number;
    readonly principal?: ReturnType<typeof ownerSession>;
  },
) =>
  harness.write((context) =>
    createCredentialAssociation(context, {
      access: harness.access,
      grant: grantFor('identity.owner.association.create', input.principal),
      appendAudit: appendAuditFor(harness),
      now,
      credentialId: input.credentialId,
      scopes: input.scopes,
      expiresAt: iso(input.expiresAt ?? financialStart + day),
      ownerViewOperations: ownerView,
    }),
  );

const resolve = (
  harness: FinancialHarness,
  principal: ReturnType<typeof agentPrincipal>,
  requiredScopes: readonly string[],
  at = now,
) =>
  harness.write((context) =>
    resolveOwnerRepresentation(context, {
      access: harness.access,
      appendAudit: appendAuditFor(harness),
      now: at,
      principal,
      operationId: 'action.list',
      requiredScopes,
      ownerId: String(enrolledHuman),
    }),
  );

const associationAudits = (harness: FinancialHarness) =>
  harness.query(
    "SELECT event_type, actor_id, subject_credential_ids_json FROM stendar_audit_records WHERE event_type LIKE 'identity.owner.association.%' ORDER BY ordinal",
  );

describe('owner credential associations', () => {
  it('lets the owner associate an agent credential within its own scopes, shows the effective scope, expiry and shared access, and audits the change as the owner', async () => {
    await withAssociations(async (harness) => {
      await seedCredential(harness, 'cred-agent');
      const created = await create(harness, {
        credentialId: 'cred-agent',
        scopes: ['action:read'],
      });
      expect(created).toMatchObject({
        kind: 'created',
        association: {
          credentialId: 'cred-agent',
          agentId: 'principal-cred-agent',
          access: 'limited',
          scopes: ['action:read'],
          effectiveScopes: ['action:read'],
          expiresAt: iso(financialStart + day),
          effectiveExpiresAt: iso(financialStart + day),
          state: 'active',
          sharedAccess: ['action.list'],
          revocationRoute: 'stendar owner associations revoke',
          version: 1,
        },
      });
      expect(await associationAudits(harness)).toEqual([
        {
          event_type: 'identity.owner.association.created',
          actor_id: String(enrolledHuman),
          subject_credential_ids_json: '["cred-agent"]',
        },
      ]);
    });
  });

  it('refuses an association without a login from the last two minutes, for an unknown, automation, ended or already associated credential, for scopes the credential lacks, and for a past expiry', async () => {
    await withAssociations(async (harness) => {
      await seedCredential(harness, 'cred-agent');
      await seedCredential(harness, 'cred-automation', { kind: 'automation' });
      await seedCredential(harness, 'cred-ended', { expiresAt: financialStart });
      const refusals = [
        await create(harness, {
          credentialId: 'cred-agent',
          scopes: ['action:read'],
          principal: ownerSession(financialStart - 2 * minute - 1),
        }),
        await create(harness, { credentialId: 'cred-missing', scopes: ['action:read'] }),
        await create(harness, { credentialId: 'cred-automation', scopes: ['action:read'] }),
        await create(harness, { credentialId: 'cred-ended', scopes: ['action:read'] }),
        await create(harness, { credentialId: 'cred-agent', scopes: ['money:move'] }),
        await create(harness, {
          credentialId: 'cred-agent',
          scopes: ['action:read'],
          expiresAt: financialStart,
        }),
      ];
      await create(harness, { credentialId: 'cred-agent', scopes: ['action:read'] });
      refusals.push(await create(harness, { credentialId: 'cred-agent', scopes: ['audit:read'] }));
      expect(refusals.map((refusal) => refusal.kind === 'refused' && refusal.reason)).toEqual([
        'presence-not-fresh',
        'credential-unknown',
        'credential-not-an-agent',
        'credential-ended',
        'scopes-not-held-by-credential',
        'expiry-not-in-future',
        'already-associated',
      ]);
    });
  });

  it('commits nothing when the owner decision no longer holds in the write', async () => {
    await withAssociations(async (harness) => {
      await seedCredential(harness, 'cred-agent');
      await harness.execute('UPDATE stendar_identity_humans SET authority_epoch = 2 WHERE id = ?', [
        String(enrolledHuman),
      ]);
      await expect(
        create(harness, { credentialId: 'cred-agent', scopes: ['action:read'] }),
      ).rejects.toBeInstanceOf(OwnerGrantWithdrawn);
      expect(
        await harness.query('SELECT id FROM stendar_identity_credential_associations'),
      ).toEqual([]);
      expect(await associationAudits(harness)).toEqual([]);
    });
  });

  it('lets an associated agent credential read for the owner only within the association, its own scopes and expiry, attributing each read to the association, and returns it to its own view at once when revoked', async () => {
    await withAssociations(async (harness) => {
      await seedCredential(harness, 'cred-agent');
      await seedCredential(harness, 'cred-unrelated');
      const created = await create(harness, {
        credentialId: 'cred-agent',
        scopes: ['action:read'],
      });
      if (created.kind !== 'created') throw new Error('expected an association');
      const associated = agentPrincipal('cred-agent', ['action:read', 'audit:read']);

      expect(await resolve(harness, associated, ['action:read'])).toEqual({
        kind: 'owner-association',
        associationId: created.association.associationId,
        ownerId: String(enrolledHuman),
        version: 1,
      });
      expect(await resolve(harness, associated, ['audit:read'])).toBeNull();
      expect(
        await resolve(harness, agentPrincipal('cred-unrelated', ['action:read']), ['action:read']),
      ).toBeNull();
      expect(
        await resolve(harness, agentPrincipal('cred-agent', ['audit:read']), ['action:read']),
      ).toBeNull();
      expect(
        await resolve(harness, agentPrincipal('cred-agent', ['action:read'], 2), ['action:read']),
      ).toBeNull();
      expect(
        await resolve(harness, associated, ['action:read'], {
          milliseconds: financialStart + day,
          recordedAt: iso(financialStart + day),
        }),
      ).toBeNull();

      const used = (await associationAudits(harness)).filter(
        (row) => row.event_type === 'identity.owner.association.used',
      );
      expect(used).toEqual([
        {
          event_type: 'identity.owner.association.used',
          actor_id: created.association.associationId,
          subject_credential_ids_json: '["cred-agent"]',
        },
      ]);

      const revoked = await harness.write((context) =>
        revokeOwnerCredentialAssociation(context, {
          access: harness.access,
          grant: grantFor('identity.owner.association.revoke'),
          appendAudit: appendAuditFor(harness),
          now,
          associationId: created.association.associationId,
          expectedVersion: 1,
          ownerViewOperations: ownerView,
        }),
      );
      expect(revoked).toMatchObject({
        kind: 'revoked',
        association: { state: 'revoked', effectiveScopes: [], sharedAccess: [], version: 2 },
      });
      expect(await resolve(harness, associated, ['action:read'])).toBeNull();
    });
  });

  it('lets the owner only narrow an association, keeps a revocation final, and lists every association with its state', async () => {
    await withAssociations(async (harness) => {
      await seedCredential(harness, 'cred-agent');
      const created = await create(harness, {
        credentialId: 'cred-agent',
        scopes: ['action:read', 'audit:read'],
      });
      if (created.kind !== 'created') throw new Error('expected an association');
      const restrict = (
        input: { readonly scopes?: readonly string[]; readonly expiresAt?: string },
        expectedVersion: number,
      ) =>
        harness.write((context) =>
          restrictCredentialAssociation(context, {
            access: harness.access,
            grant: grantFor('identity.owner.association.restrict'),
            appendAudit: appendAuditFor(harness),
            now,
            associationId: created.association.associationId,
            expectedVersion,
            ownerViewOperations: ownerView,
            ...input,
          }),
        );
      expect(await restrict({ scopes: ['action:read', 'action:propose'] }, 1)).toEqual({
        kind: 'refused',
        reason: 'not-narrower',
      });
      expect(await restrict({ expiresAt: iso(financialStart + 2 * day) }, 1)).toEqual({
        kind: 'refused',
        reason: 'not-narrower',
      });
      expect(await restrict({ scopes: ['audit:read'] }, 2)).toEqual({
        kind: 'refused',
        reason: 'version-mismatch',
      });
      expect(
        await restrict({ scopes: ['audit:read'], expiresAt: iso(financialStart + minute) }, 1),
      ).toMatchObject({
        kind: 'restricted',
        association: {
          scopes: ['audit:read'],
          expiresAt: iso(financialStart + minute),
          sharedAccess: ['audit.read'],
          version: 2,
        },
      });
      await harness.write((context) =>
        revokeOwnerCredentialAssociation(context, {
          access: harness.access,
          grant: grantFor('identity.owner.association.revoke'),
          appendAudit: appendAuditFor(harness),
          now,
          associationId: created.association.associationId,
          expectedVersion: 2,
          ownerViewOperations: ownerView,
        }),
      );
      expect(await restrict({ scopes: ['audit:read'] }, 3)).toEqual({
        kind: 'refused',
        reason: 'revoked',
      });
      const listed = await harness.write((context) =>
        listOwnerCredentialAssociations(context, {
          access: harness.access,
          grant: grantFor('identity.owner.associations.list'),
          now,
          ownerViewOperations: ownerView,
        }),
      );
      expect(listed.map((association) => [association.state, association.version])).toEqual([
        ['revoked', 3],
      ]);
      expect((await associationAudits(harness)).map((row) => row.event_type)).toEqual([
        'identity.owner.association.created',
        'identity.owner.association.restricted',
        'identity.owner.association.revoked',
      ]);
    });
  });

  it('keeps the table narrow-only, final on revocation, one live association per credential, and every row kept, whoever writes it', async () => {
    await withAssociations(async (harness) => {
      await seedCredential(harness, 'cred-agent');
      const created = await create(harness, {
        credentialId: 'cred-agent',
        scopes: ['action:read'],
      });
      if (created.kind !== 'created') throw new Error('expected an association');
      const id = created.association.associationId;
      const attempts = [
        `UPDATE stendar_identity_credential_associations SET scopes_json = '["action:read","audit:read"]', version = 2 WHERE id = '${id}'`,
        `UPDATE stendar_identity_credential_associations SET expires_at = '${iso(financialStart + 2 * day)}', version = 2 WHERE id = '${id}'`,
        `UPDATE stendar_identity_credential_associations SET access = 'unrestricted', scopes_json = NULL, version = 2 WHERE id = '${id}'`,
        `UPDATE stendar_identity_credential_associations SET scopes_json = '["action:read"]' WHERE id = '${id}'`,
        `DELETE FROM stendar_identity_credential_associations WHERE id = '${id}'`,
        `INSERT INTO stendar_identity_credential_associations (id, principal_id, credential_kind, credential_ref, access, scopes_json, expires_at, created_at, decision_operation_id, decision_input_digest, version, updated_at) VALUES ('cra_${'0'.repeat(32)}', '${String(enrolledHuman)}', 'agent-credential', 'cred-agent', 'limited', '["action:read"]', '${iso(financialStart + day)}', '${iso(financialStart)}', 'identity.owner.association.create', '${'b'.repeat(64)}', 1, '${iso(financialStart)}')`,
        `INSERT INTO stendar_identity_credential_associations (id, principal_id, credential_kind, credential_ref, access, scopes_json, expires_at, created_at, decision_operation_id, decision_input_digest, version, updated_at) VALUES ('cra_${'1'.repeat(32)}', '${String(enrolledHuman)}', 'agent-credential', 'cred-missing', 'limited', '["action:read"]', '${iso(financialStart + day)}', '${iso(financialStart)}', 'identity.owner.association.create', '${'b'.repeat(64)}', 1, '${iso(financialStart)}')`,
      ];
      for (const sql of attempts) {
        await expect(harness.execute(sql), sql).rejects.toThrow();
      }
      await harness.execute(
        `UPDATE stendar_identity_credential_associations SET revoked_at = '${iso(financialStart)}', version = 2 WHERE id = '${id}'`,
      );
      await expect(
        harness.execute(
          `UPDATE stendar_identity_credential_associations SET revoked_at = NULL, version = 3 WHERE id = '${id}'`,
        ),
      ).rejects.toThrow();
      expect(
        await create(harness, { credentialId: 'cred-agent', scopes: ['action:read'] }),
      ).toMatchObject({ kind: 'created' });
    });
  });
});
