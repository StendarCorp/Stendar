import { afterEach, describe, expect, it } from 'vitest';
import { canonicalJsonSha256, canonicalJsonStringify } from '@stendar/control/contracts';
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
  OWNER_CONFIRMATION_LIFETIME_MILLISECONDS,
  OWNER_CONFIRMATION_JUDGED_FACT_DEFINITIONS,
  OWNER_CONFIRMATION_PERSISTENCE_DEFINITIONS,
  readOwnerConfirmation,
  requestOwnerConfirmation,
} from '@stendar/control/identity/owner/confirmations';
import {
  CREDENTIAL_ASSOCIATION_PERSISTENCE_DEFINITIONS,
  insertCredentialAssociation,
} from '@stendar/control/identity/owner/credential-associations';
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
const listedAs = 'when-it-widens' as const;
const offeredDecisions = [{ operationId, ownerConfirms: listedAs }];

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

const acceptOffer = (
  harness: FinancialHarness,
  input: {
    readonly credentialId: string;
    readonly associationId: string;
    readonly terms: Readonly<Record<string, unknown>>;
  },
) =>
  harness.write((context) => {
    const id = `cao_${input.associationId.slice(4)}`;
    harness.access.execute(
      context,
      "INSERT INTO stendar_identity_owner_association_offers (id, principal_id, credential_kind, credential_ref, access, expires_at, terms_json, terms_digest, confirmation, owner_authority_epoch, created_at, offer_expires_at, decision_operation_id, decision_input_digest, state, resolved_at, association_id) VALUES (?, ?, 'agent-credential', ?, 'unrestricted', NULL, ?, ?, 'same-computer', 1, ?, ?, 'identity.owner.association.offer.create', ?, 'pending', NULL, NULL)",
      [
        id,
        enrolledHuman,
        input.credentialId,
        canonicalJsonStringify(input.terms),
        canonicalJsonSha256(input.terms),
        iso(financialStart - minute),
        iso(financialStart + 9 * minute),
        'b'.repeat(64),
      ],
    );
    harness.access.execute(
      context,
      "UPDATE stendar_identity_owner_association_offers SET state = 'accepted', resolved_at = ?, association_id = ? WHERE id = ?",
      [iso(financialStart), input.associationId, id],
    );
  });

const link = async (
  harness: FinancialHarness,
  credentialId: string,
  access: 'unrestricted' | 'limited' = 'unrestricted',
  expiresAt: string | null = iso(financialStart + 30 * day),
  terms: Readonly<Record<string, unknown>> = { revision: 2, ownerDecisions: offeredDecisions },
) => {
  const association = await harness.write((context) =>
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
  if (access === 'unrestricted') {
    await acceptOffer(harness, { credentialId, associationId: association.id, terms });
  }
  return association;
};

const withLinks = (run: (harness: FinancialHarness) => Promise<void>) =>
  withFinancialDatabase(async (harness) => {
    await harness.write((context) => {
      for (const definition of [
        ...CREDENTIAL_ASSOCIATION_PERSISTENCE_DEFINITIONS,
        ...ASSOCIATION_OFFER_PERSISTENCE_DEFINITIONS,
        ...OWNER_CONFIRMATION_PERSISTENCE_DEFINITIONS,
        ...OWNER_CONFIRMATION_JUDGED_FACT_DEFINITIONS,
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
    readonly listedAs?: 'always' | 'when-it-widens';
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
              listedAs: options.listedAs ?? listedAs,
            },
          }),
      nowMilliseconds: options.now === undefined ? financialStart + minute : options.now,
    }),
  );

describe('owner decisions through an unrestricted association', () => {
  it("lets a linked credential decide for the owner only where the contract allows it and its stored and presented scopes hold the kind's scope", async () => {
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

  it('decides only what the offer the agent accepted listed, with the same rule for asking the owner', async () => {
    await withLinks(async (harness) => {
      for (const id of ['cred-first-terms', 'cred-other-decision', 'cred-listed']) {
        await seedCredential(harness, id);
      }
      await link(harness, 'cred-first-terms', 'unrestricted', iso(financialStart + 30 * day), {
        revision: 1,
      });
      await link(harness, 'cred-other-decision', 'unrestricted', iso(financialStart + 30 * day), {
        revision: 2,
        ownerDecisions: [
          { operationId: 'authority.card-approval-cap.set', ownerConfirms: listedAs },
        ],
      });
      await link(harness, 'cred-listed');
      for (const id of ['cred-first-terms', 'cred-other-decision']) {
        expect(await decide(harness, agent(id))).toEqual({
          kind: 'refused',
          reason: 'decision-not-offered',
        });
      }
      expect(await decide(harness, agent('cred-listed'), { listedAs: 'always' })).toEqual({
        kind: 'refused',
        reason: 'decision-not-offered',
      });
      expect(await decide(harness, agent('cred-listed'))).toMatchObject({ kind: 'owner-decision' });
    });
  });

  it('rechecks the link in the committing write and withdraws the decision when the link or the owner changed', async () => {
    await withLinks(async (harness) => {
      await seedCredential(harness, 'cred-linked');
      const association = await link(harness, 'cred-linked');
      const grant = {
        principal: agent('cred-linked'),
        operationId,
        inputDigest,
        throughAssociation: { requiredScopes: [settingsScope], ownerConfirms: false, listedAs },
        decidedForOwnerId: String(enrolledHuman),
      };
      const throughAssociation = { nowMilliseconds: financialStart + minute };
      expect(
        await harness.write((context) =>
          confirmGrantInTransaction(context, { access: harness.access, grant, throughAssociation }),
        ),
      ).toMatchObject({
        ownerId: String(enrolledHuman),
        credentialAssociation: { associationId: association.id, credentialId: 'cred-linked' },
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
            throughAssociation,
          }),
        ),
      ).rejects.toBeInstanceOf(OwnerGrantWithdrawn);
      await harness.execute(
        'UPDATE stendar_identity_credential_associations SET revoked_at = ?, version = 2, updated_at = ? WHERE id = ?',
        [iso(financialStart), iso(financialStart), association.id],
      );
      await expect(
        harness.write((context) =>
          confirmGrantInTransaction(context, { access: harness.access, grant, throughAssociation }),
        ),
      ).rejects.toBeInstanceOf(OwnerGrantWithdrawn);
    });
  });
});

describe('asks a linked credential makes of the owner', () => {
  it('returns the waiting ask for the same request, and once it has expired settles it expired and starts a new one', async () => {
    await withLinks(async (harness) => {
      await seedCredential(harness, 'cred-asking');
      const association = await link(harness, 'cred-asking');
      const audits: unknown[] = [];
      const ask = (milliseconds: number) =>
        harness.write((context) =>
          requestOwnerConfirmation(context, {
            access: harness.access,
            appendAudit: (_context, record) => {
              audits.push(record);
            },
            ownerId: String(enrolledHuman),
            associationId: association.id,
            credentialId: 'cred-asking',
            credentialRevocationVersion: 1,
            agentId: 'principal-cred-asking',
            operationId: 'authority.emergency.resume',
            inputJson: '{}',
            inputDigest,
            judgedFactJson: '{"kind":"read","value":[]}',
            now: { milliseconds, recordedAt: iso(milliseconds) },
          }),
        );
      const first = await ask(financialStart);
      expect((await ask(financialStart + 5 * minute)).id).toBe(first.id);
      const later = await ask(financialStart + OWNER_CONFIRMATION_LIFETIME_MILLISECONDS + minute);
      expect(later.id).not.toBe(first.id);
      expect(later.state).toBe('pending');
      const settled = await harness.write((context) =>
        readOwnerConfirmation(context, { access: harness.access, confirmationId: first.id }),
      );
      expect(settled?.state).toBe('expired');
    });
  });
});
