import { afterEach, describe, expect, it } from 'vitest';
import { appendAuditRecord, makeAuditPersistence } from '@stendar/control/audit/assembly';
import {
  HumanSessionPrincipalContextSchema,
  NonHumanCredentialPrincipalContextSchema,
} from '@stendar/control/contracts/domain-envelopes';
import {
  confirmGrantInTransaction,
  decideAsOwner,
  OwnerGrantWithdrawn,
} from '@stendar/control/identity/owner/assembly';
import { ASSOCIATION_OFFER_PERSISTENCE_DEFINITIONS } from '@stendar/control/identity/owner/association-offers';
import {
  CREDENTIAL_ASSOCIATION_PERSISTENCE_DEFINITIONS,
  insertCredentialAssociation,
} from '@stendar/control/identity/owner/credential-associations';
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
const settingsScope = 'approvals:set-settings';
const capScope = 'approvals:set-card-cap';
const operationId = 'authority.approval-settings.set';
const inputDigest = 'c'.repeat(64);

const agent = (credentialId: string, scopes: readonly string[] = [settingsScope]) =>
  NonHumanCredentialPrincipalContextSchema.parse({
    kind: 'non-human-credential',
    principalId: `principal-${credentialId}`,
    principalKind: 'agent',
    credentialId,
    expiresAt: iso(financialStart + 60 * day),
    revocationVersion: 1,
    workspaceId: 'default',
    scopes,
  });

const owner = HumanSessionPrincipalContextSchema.parse({
  kind: 'human-session',
  humanId: String(enrolledHuman),
  authenticator: { methodClass: 'secret-knowledge', strength: 'single-factor' },
  runtimeInstanceId: 'runtime-decisions',
  sessionId: 'session-decisions',
  authenticatedAt: iso(financialStart - minute),
  authorityEpoch: 1,
  workspaceId: 'default',
  scopes: [],
});

const seedCredential = (
  harness: FinancialHarness,
  credentialId: string,
  scopes: readonly string[] = [settingsScope],
) =>
  harness.write((context) => {
    harness.access.execute(
      context,
      "INSERT INTO stendar_identity_non_human_principals (id, kind, display_name, deciding_human_id, decision_reference, created_at, revocation_version, workspace_id) VALUES (?, 'agent', 'Agent', ?, 'decision-seeded', ?, 1, 'default')",
      [`principal-${credentialId}`, enrolledHuman, iso(financialStart)],
    );
    harness.access.execute(
      context,
      'INSERT INTO stendar_identity_credentials (id, principal_id, verifier, scopes_json, expires_at, issued_at, revocation_version, revoked_at) VALUES (?, ?, zeroblob(32), ?, ?, ?, 1, NULL)',
      [
        credentialId,
        `principal-${credentialId}`,
        JSON.stringify(scopes),
        iso(financialStart + 60 * day),
        iso(financialStart - day),
      ],
    );
  });

const link = (
  harness: FinancialHarness,
  credentialId: string,
  access: 'unrestricted' | 'limited' = 'unrestricted',
  expiresAt: string | null = iso(financialStart + 30 * day),
) =>
  harness.write((context) =>
    insertCredentialAssociation(context, {
      access: harness.access,
      principalId: enrolledHuman,
      credentialKind: 'agent-credential',
      credentialRef: credentialId,
      associationAccess: access,
      scopes: access === 'limited' ? ['audit:read'] : null,
      expiresAt: access === 'limited' ? (expiresAt ?? iso(financialStart + day)) : expiresAt,
      createdAt: iso(financialStart),
      decisionOperationId: 'identity.owner.association.offer.create',
      decisionInputDigest: 'b'.repeat(64),
    }),
  );

const withLinks = (run: (harness: FinancialHarness) => Promise<void>) =>
  withFinancialDatabase(async (harness) => {
    await harness.write((context) => {
      for (const definition of [
        ...CREDENTIAL_ASSOCIATION_PERSISTENCE_DEFINITIONS,
        ...ASSOCIATION_OFFER_PERSISTENCE_DEFINITIONS,
      ]) {
        harness.access.execute(context, definition.createStatement);
      }
    });
    await run(harness);
  });

const decide = (
  harness: FinancialHarness,
  principal: ReturnType<typeof agent> | typeof owner,
  options: {
    readonly requiredScopes?: readonly string[];
    readonly ownerConfirms?: boolean;
    readonly through?: boolean;
    readonly now?: number | null;
  } = {},
) =>
  harness.write((context) =>
    decideAsOwner(context, {
      access: harness.access,
      principal,
      operationId,
      inputDigest,
      ...(options.through === false
        ? {}
        : {
            throughAssociation: {
              requiredScopes: options.requiredScopes ?? [settingsScope],
              ownerConfirms: options.ownerConfirms ?? false,
            },
          }),
      nowMilliseconds: options.now === undefined ? financialStart + minute : options.now,
    }),
  );

const appendAuditFor =
  (harness: FinancialHarness) =>
  (context: TransactionContext, record: Parameters<typeof appendAuditRecord>[1]['record']) => {
    appendAuditRecord(context, {
      persistence: makeAuditPersistence({ resource: harness.resource, access: harness.access }),
      record,
    });
  };

const decidedAudits = (harness: FinancialHarness) =>
  harness.query(
    "SELECT actor_id, evidence_json FROM stendar_audit_records WHERE event_type = 'identity.owner.association.decided' ORDER BY ordinal",
  );

describe('owner decisions through an unrestricted association', () => {
  it("lets a linked agent decide for the owner only where the contract allows it, its stored and presented scopes hold the kind's scope, and the input doesn't name the agent itself", async () => {
    await withLinks(async (harness) => {
      await seedCredential(harness, 'cred-linked');
      const association = await link(harness, 'cred-linked');
      expect(await decide(harness, agent('cred-linked'))).toMatchObject({
        kind: 'owner-decision',
        ownerId: String(enrolledHuman),
        operationId,
        inputDigest,
        credentialAssociation: { associationId: association.id, credentialId: 'cred-linked' },
      });
      expect(await decide(harness, agent('cred-linked'), { through: false })).toEqual({
        kind: 'refused',
        reason: 'decided-only-by-the-owner',
      });
      expect(await decide(harness, agent('cred-linked'), { ownerConfirms: true })).toEqual({
        kind: 'refused',
        reason: 'owner-confirms-each-time',
      });
      expect(await decide(harness, agent('cred-linked', []))).toEqual({
        kind: 'refused',
        reason: 'scope-not-held',
      });
      expect(await decide(harness, agent('cred-linked'), { now: null })).toEqual({
        kind: 'refused',
        reason: 'clock-uncertain',
      });
      expect(await decide(harness, owner)).toMatchObject({
        kind: 'owner-decision',
        credentialAssociation: null,
      });
    });
  });

  it('never lets an existing link make a kind of owner decision whose scope its credential lacks, even when the agent presents that scope', async () => {
    await withLinks(async (harness) => {
      await seedCredential(harness, 'cred-linked');
      await link(harness, 'cred-linked');
      expect(
        await decide(harness, agent('cred-linked', [settingsScope, capScope]), {
          requiredScopes: [capScope],
        }),
      ).toEqual({ kind: 'refused', reason: 'scope-not-held' });
    });
  });

  it('refuses a limited, expired or revoked link, a revoked credential, and a credential with no link', async () => {
    await withLinks(async (harness) => {
      for (const id of [
        'cred-limited',
        'cred-lapsed',
        'cred-revoked-link',
        'cred-ended',
        'cred-alone',
      ]) {
        await seedCredential(harness, id);
      }
      await link(harness, 'cred-limited', 'limited');
      await link(harness, 'cred-lapsed', 'unrestricted', iso(financialStart + minute));
      const revoked = await link(harness, 'cred-revoked-link');
      await harness.execute(
        'UPDATE stendar_identity_credential_associations SET revoked_at = ?, version = 2, updated_at = ? WHERE id = ?',
        [iso(financialStart), iso(financialStart), revoked.id],
      );
      await link(harness, 'cred-ended');
      await harness.execute(
        'UPDATE stendar_identity_credentials SET revoked_at = ?, revocation_version = 2 WHERE id = ?',
        [iso(financialStart), 'cred-ended'],
      );
      for (const id of [
        'cred-limited',
        'cred-lapsed',
        'cred-revoked-link',
        'cred-ended',
        'cred-alone',
      ]) {
        expect(await decide(harness, agent(id))).toEqual({
          kind: 'refused',
          reason: 'no-unrestricted-association',
        });
      }
    });
  });

  it('rechecks the link in the committing write, records the decision under the association, and withdraws it when the link or the owner changed', async () => {
    await withLinks(async (harness) => {
      await seedCredential(harness, 'cred-linked');
      const association = await link(harness, 'cred-linked');
      const grant = {
        principal: agent('cred-linked'),
        operationId,
        inputDigest,
        throughAssociation: { requiredScopes: [settingsScope], ownerConfirms: false },
        decidedForOwnerId: String(enrolledHuman),
      };
      const now = {
        milliseconds: financialStart + minute,
        recordedAt: iso(financialStart + minute),
      };
      await harness.write((context) =>
        confirmGrantInTransaction(context, {
          access: harness.access,
          grant,
          throughAssociation: { appendAudit: appendAuditFor(harness), now },
        }),
      );
      const audits = await decidedAudits(harness);
      expect(audits.map((row) => row.actor_id)).toEqual([association.id]);
      expect(JSON.parse(String(audits[0]?.evidence_json))).toMatchObject({
        associationId: association.id,
        credentialId: 'cred-linked',
        ownerId: String(enrolledHuman),
        operationId,
        inputDigest,
      });
      await expect(
        harness.write((context) =>
          confirmGrantInTransaction(context, { access: harness.access, grant }),
        ),
      ).rejects.toBeInstanceOf(OwnerGrantWithdrawn);
      await expect(
        harness.write((context) =>
          confirmGrantInTransaction(context, {
            access: harness.access,
            grant: { ...grant, decidedForOwnerId: 'human-someone-else' },
            throughAssociation: { appendAudit: appendAuditFor(harness), now },
          }),
        ),
      ).rejects.toBeInstanceOf(OwnerGrantWithdrawn);
      await harness.execute(
        'UPDATE stendar_identity_credential_associations SET revoked_at = ?, version = 2, updated_at = ? WHERE id = ?',
        [iso(financialStart), iso(financialStart), association.id],
      );
      await expect(
        harness.write((context) =>
          confirmGrantInTransaction(context, {
            access: harness.access,
            grant,
            throughAssociation: { appendAudit: appendAuditFor(harness), now },
          }),
        ),
      ).rejects.toBeInstanceOf(OwnerGrantWithdrawn);
      expect(await decidedAudits(harness)).toHaveLength(1);
    });
  });
});
