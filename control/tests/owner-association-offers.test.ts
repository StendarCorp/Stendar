import { afterEach, describe, expect, it } from 'vitest';
import { canonicalJsonSha256, canonicalJsonStringify } from '@stendar/control/contracts';
import { matching } from '../../tests/matchers.js';
import { appendAuditRecord, makeAuditPersistence } from '@stendar/control/audit/assembly';
import {
  HumanSessionPrincipalContextSchema,
  NonHumanCredentialPrincipalContextSchema,
} from '@stendar/control/contracts/domain-envelopes';
import {
  ASSOCIATION_OFFER_LIST_MAXIMUM,
  acceptOfferForCredential,
  createAssociationOffer,
  inspectOfferForCredential,
  listOwnerAssociationOffers,
  previewAssociationOffer,
  readOwnerAssociationOffer,
  withdrawAssociationOffer,
} from '@stendar/control/identity/owner/association-offer-programs';
import {
  ASSOCIATION_OFFER_PERSISTENCE_DEFINITIONS,
  insertAssociationOffer,
} from '@stendar/control/identity/owner/association-offers';
import { OwnerGrantWithdrawn } from '@stendar/control/identity/owner/assembly';
import {
  createCredentialAssociation,
  resolveOwnerRepresentation,
  restrictCredentialAssociation,
  revokeOwnerCredentialAssociation,
} from '@stendar/control/identity/owner/credential-association-programs';
import { CREDENTIAL_ASSOCIATION_PERSISTENCE_DEFINITIONS } from '@stendar/control/identity/owner/credential-associations';
import {
  createOwnerAssociationOperations,
  digestsItsTerms,
  offersTermsAs,
  ownerAssociationOfferAcceptContract,
  ownerAssociationOfferCreateContract,
  ownerAssociationOfferInspectContract,
  ownerAssociationOfferReadContract,
} from '@stendar/control/identity/owner/operations';
import { commitEnrollmentAuthenticator } from '@stendar/control/identity/assembly';
import {
  RECOVERY_CODE_PERSISTENCE_DEFINITIONS,
  commitEnrollmentRecoverySet,
  recoveryCodeSetId,
} from '@stendar/control/identity/recovery/assembly';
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
const at = (milliseconds: number) => ({ milliseconds, recordedAt: iso(milliseconds) });
const now = at(financialStart);
const ownerView = [
  { operationId: 'action.list', requiredScopes: ['action:read'] },
  { operationId: 'audit.read', requiredScopes: ['audit:read'] },
  { operationId: 'books.list', requiredScopes: ['books:read'] },
];

const ownerSession = (authenticatedAt = financialStart - minute, humanId = String(enrolledHuman)) =>
  HumanSessionPrincipalContextSchema.parse({
    kind: 'human-session',
    humanId,
    authenticator: { methodClass: 'secret-knowledge', strength: 'single-factor' },
    runtimeInstanceId: 'runtime-offers',
    sessionId: 'session-offers',
    authenticatedAt: iso(authenticatedAt),
    authorityEpoch: 1,
    workspaceId: 'default',
    scopes: [],
  });

const grantFor = (operationId: string, principal = ownerSession()) => ({
  principal,
  operationId,
  inputDigest: 'b'.repeat(64),
});

const agentPrincipal = (
  credentialId: string,
  revocationVersion = 1,
  scopes: readonly string[] = ['action:read', 'audit:read'],
) =>
  NonHumanCredentialPrincipalContextSchema.parse({
    kind: 'non-human-credential',
    principalId: `principal-${credentialId}`,
    principalKind: 'agent',
    credentialId,
    expiresAt: iso(financialStart + 60 * day),
    revocationVersion,
    workspaceId: 'default',
    scopes,
  });

const seedCredential = (
  harness: FinancialHarness,
  credentialId: string,
  kind: 'agent' | 'automation' = 'agent',
) =>
  harness.write((context) => {
    harness.access.execute(
      context,
      "INSERT INTO stendar_identity_non_human_principals (id, kind, display_name, deciding_human_id, decision_reference, created_at, revocation_version, workspace_id) VALUES (?, ?, 'Agent', ?, 'decision-seeded', ?, 1, 'default')",
      [`principal-${credentialId}`, kind, enrolledHuman, iso(financialStart)],
    );
    harness.access.execute(
      context,
      'INSERT INTO stendar_identity_credentials (id, principal_id, verifier, scopes_json, expires_at, issued_at, revocation_version, revoked_at) VALUES (?, ?, zeroblob(32), ?, ?, ?, 1, NULL)',
      [
        credentialId,
        `principal-${credentialId}`,
        JSON.stringify(['action:read', 'audit:read']),
        iso(financialStart + 60 * day),
        iso(financialStart - day),
      ],
    );
  });

const withOffers = (run: (harness: FinancialHarness) => Promise<void>) =>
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

const appendAuditFor =
  (harness: FinancialHarness) =>
  (context: TransactionContext, record: Parameters<typeof appendAuditRecord>[1]['record']) => {
    appendAuditRecord(context, {
      persistence: makeAuditPersistence({ resource: harness.resource, access: harness.access }),
      record,
    });
  };

const preview = (
  harness: FinancialHarness,
  credentialId: string,
  expiresAt: string | null = iso(financialStart + 30 * day),
) =>
  harness.write((context) =>
    previewAssociationOffer(context, {
      access: harness.access,
      grant: grantFor('identity.owner.association.offer.preview'),
      now,
      credentialId,
      expiresAt,
      ownerViewOperations: ownerView,
    }),
  );

const offer = (
  harness: FinancialHarness,
  input: {
    readonly credentialId: string;
    readonly termsDigest: string;
    readonly expiresAt?: string | null;
    readonly principal?: ReturnType<typeof ownerSession>;
    readonly when?: ReturnType<typeof at>;
  },
) =>
  harness.write((context) =>
    createAssociationOffer(context, {
      access: harness.access,
      grant: grantFor('identity.owner.association.offer.create', input.principal),
      appendAudit: appendAuditFor(harness),
      now: input.when ?? now,
      credentialId: input.credentialId,
      expiresAt: input.expiresAt === undefined ? iso(financialStart + 30 * day) : input.expiresAt,
      termsDigest: input.termsDigest,
      confirmation: 'same-computer',
      ownerViewOperations: ownerView,
    }),
  );

const offered = async (harness: FinancialHarness, credentialId: string) => {
  const previewed = await preview(harness, credentialId);
  if (previewed.kind !== 'previewed') throw new Error('expected terms');
  const created = await offer(harness, { credentialId, termsDigest: previewed.termsDigest });
  if (created.kind !== 'offered') throw new Error('expected an offer');
  return created.offer;
};

const accept = (
  harness: FinancialHarness,
  input: {
    readonly offerId: string;
    readonly termsDigest: string;
    readonly principal?: ReturnType<typeof agentPrincipal>;
    readonly when?: ReturnType<typeof at>;
    readonly operations?: typeof ownerView;
  },
) =>
  harness.write((context) =>
    acceptOfferForCredential(context, {
      access: harness.access,
      appendAudit: appendAuditFor(harness),
      now: input.when ?? at(financialStart + minute),
      principal: input.principal ?? agentPrincipal('cred-agent'),
      offerId: input.offerId,
      termsDigest: input.termsDigest,
      ownerViewOperations: input.operations ?? ownerView,
    }),
  );

const offerAudits = (harness: FinancialHarness) =>
  harness.query(
    "SELECT event_type, actor_id, evidence_json FROM stendar_audit_records WHERE event_type LIKE 'identity.owner.association.%' ORDER BY ordinal",
  );

const offerState = async (harness: FinancialHarness, offerId: string) =>
  (
    await harness.query(
      'SELECT state FROM stendar_identity_owner_association_offers WHERE id = ?',
      [offerId],
    )
  )[0]?.state;

const ownerRows = async (harness: FinancialHarness) => ({
  owner: await harness.query('SELECT * FROM stendar_identity_owner ORDER BY rowid'),
  passphrase: await harness.query(
    'SELECT * FROM stendar_identity_passphrase_authenticators ORDER BY human_id',
  ),
  recoverySets: await harness.query(
    'SELECT * FROM stendar_identity_recovery_code_sets ORDER BY id',
  ),
  recoveryCodes: await harness.query(
    'SELECT * FROM stendar_identity_recovery_codes ORDER BY set_id, ordinal',
  ),
});

describe('owner association offers', () => {
  it('shows the owner every owner-view operation the credential can use, and offers exactly those terms to that credential for ten minutes', async () => {
    await withOffers(async (harness) => {
      await seedCredential(harness, 'cred-agent');
      const previewed = await preview(harness, 'cred-agent');
      expect(previewed).toMatchObject({
        kind: 'previewed',
        terms: {
          ownerId: String(enrolledHuman),
          credentialId: 'cred-agent',
          agentId: 'principal-cred-agent',
          agentDisplayName: 'Agent',
          credentialIssuedAt: iso(financialStart - day),
          credentialExpiresAt: iso(financialStart + 60 * day),
          credentialScopes: ['action:read', 'audit:read'],
          access: 'unrestricted',
          expiresAt: iso(financialStart + 30 * day),
          ownerView: ['action.list', 'audit.read'],
        },
      });
      if (previewed.kind !== 'previewed') throw new Error('expected terms');
      expect(digestsItsTerms(previewed)).toBe(true);
      const created = await offer(harness, {
        credentialId: 'cred-agent',
        termsDigest: previewed.termsDigest,
      });
      expect(created).toMatchObject({
        kind: 'offered',
        offer: {
          terms: previewed.terms,
          termsDigest: previewed.termsDigest,
          confirmation: 'same-computer',
          state: 'pending',
          offerExpiresAt: iso(financialStart + 10 * minute),
          associationId: null,
        },
      });
      expect(created.kind === 'offered' && offersTermsAs('pending')(created)).toBe(true);
      expect(
        await harness.write((context) =>
          inspectOfferForCredential(context, {
            access: harness.access,
            now,
            principal: agentPrincipal('cred-agent'),
          }),
        ),
      ).toMatchObject({ termsDigest: previewed.termsDigest, state: 'pending' });
      expect(
        await harness.query('SELECT id FROM stendar_identity_credential_associations'),
      ).toEqual([]);
    });
  });

  it('requires a fresh review if the registered name or issue date changes', async () => {
    await withOffers(async (harness) => {
      await seedCredential(harness, 'cred-agent');
      const shown = await preview(harness, 'cred-agent');
      if (shown.kind !== 'previewed') throw new Error('expected terms');
      await harness.execute(
        "UPDATE stendar_identity_non_human_principals SET display_name = 'Renamed' WHERE id = 'principal-cred-agent'",
      );
      expect(
        await offer(harness, { credentialId: 'cred-agent', termsDigest: shown.termsDigest }),
      ).toEqual({ kind: 'refused', reason: 'terms-changed' });
      const pending = await offered(harness, 'cred-agent');
      await harness.execute(
        "UPDATE stendar_identity_credentials SET issued_at = ? WHERE id = 'cred-agent'",
        [iso(financialStart)],
      );
      expect(await accept(harness, pending)).toEqual({ kind: 'refused', reason: 'terms-changed' });
      expect(await offerState(harness, pending.offerId)).toBe('void');
      expect(
        await harness.query('SELECT id FROM stendar_identity_credential_associations'),
      ).toEqual([]);
    });
  });

  it('reads a stored revision 1 offer and accepts only its original terms', async () => {
    await withOffers(async (harness) => {
      await seedCredential(harness, 'cred-agent');
      const terms = {
        revision: 1,
        ownerId: String(enrolledHuman),
        ownerAuthorityEpoch: 1,
        credentialId: 'cred-agent',
        agentId: 'principal-cred-agent',
        credentialScopes: ['action:read', 'audit:read'],
        credentialExpiresAt: iso(financialStart + 60 * day),
        access: 'unrestricted',
        expiresAt: iso(financialStart + 30 * day),
        ownerView: ['action.list', 'audit.read'],
      };
      const termsDigest = canonicalJsonSha256(terms);
      const stored = await harness.write((context) =>
        insertAssociationOffer(context, {
          access: harness.access,
          principalId: enrolledHuman,
          credentialKind: 'agent-credential',
          credentialRef: terms.credentialId,
          offerAccess: 'unrestricted',
          expiresAt: terms.expiresAt,
          termsJson: canonicalJsonStringify(terms),
          termsDigest,
          confirmation: 'same-computer',
          ownerAuthorityEpoch: terms.ownerAuthorityEpoch,
          createdAt: now.recordedAt,
          offerExpiresAt: iso(financialStart + 10 * minute),
          decisionOperationId: 'identity.owner.association.offer.create',
          decisionInputDigest: 'b'.repeat(64),
        }),
      );
      const read = await harness.write((context) =>
        readOwnerAssociationOffer(context, {
          access: harness.access,
          grant: grantFor('identity.owner.association.offer.read'),
          offerId: stored.id,
          now,
        }),
      );
      expect(ownerAssociationOfferReadContract.output.parse(read)).toMatchObject({
        kind: 'found',
        offer: { terms, termsDigest },
      });
      expect(read.kind === 'found' && digestsItsTerms(read.offer)).toBe(true);
      const fresh = await preview(harness, 'cred-agent');
      if (fresh.kind !== 'previewed') throw new Error('expected terms');
      expect(await accept(harness, { offerId: stored.id, termsDigest: fresh.termsDigest })).toEqual(
        { kind: 'refused', reason: 'terms-digest-mismatch' },
      );
      expect(await accept(harness, { offerId: stored.id, termsDigest })).toMatchObject({
        kind: 'accepted',
        offer: { terms, termsDigest },
      });
    });
  });

  it('makes the association only when the credential accepts the same terms, attributes the offer to the owner and the acceptance to the agent, and preserves the owner, passphrase and recovery codes', async () => {
    await withOffers(async (harness) => {
      await seedCredential(harness, 'cred-agent');
      await harness.write((context) => {
        for (const definition of RECOVERY_CODE_PERSISTENCE_DEFINITIONS) {
          harness.access.execute(context, definition.createStatement);
        }
        commitEnrollmentAuthenticator(context, {
          access: harness.access,
          humanId: enrolledHuman,
          salt: new Uint8Array(16).fill(1),
          verifier: new Uint8Array(32).fill(2),
        });
        commitEnrollmentRecoverySet(context, {
          access: harness.access,
          humanId: enrolledHuman,
          choice: 'create',
          setId: recoveryCodeSetId(`rcs_${'d'.repeat(32)}`),
          createdAt: now.recordedAt,
          records: Array.from({ length: 8 }, (_, index) => ({
            salt: new Uint8Array(16).fill(index + 1),
            verifier: new Uint8Array(32).fill(index + 2),
          })),
        });
      });
      const ownerBefore = await ownerRows(harness);
      expect(ownerBefore.passphrase).toHaveLength(1);
      expect(ownerBefore.recoverySets).toHaveLength(1);
      expect(ownerBefore.recoveryCodes).toHaveLength(8);
      const pending = await offered(harness, 'cred-agent');
      const accepted = await accept(harness, {
        offerId: pending.offerId,
        termsDigest: pending.termsDigest,
      });
      expect(accepted).toMatchObject({ kind: 'accepted', offer: { state: 'accepted' } });
      if (accepted.kind !== 'accepted') return;
      expect(
        await harness.query(
          'SELECT access, scopes_json, principal_id, credential_ref, expires_at FROM stendar_identity_credential_associations',
        ),
      ).toEqual([
        {
          access: 'unrestricted',
          scopes_json: null,
          principal_id: String(enrolledHuman),
          credential_ref: 'cred-agent',
          expires_at: iso(financialStart + 30 * day),
        },
      ]);
      const audits = await offerAudits(harness);
      expect(audits.map((row) => [row.event_type, row.actor_id])).toEqual([
        ['identity.owner.association.offer.created', String(enrolledHuman)],
        ['identity.owner.association.offer.accepted', 'principal-cred-agent'],
        ['identity.owner.association.created', String(enrolledHuman)],
      ]);
      expect(JSON.parse(String(audits[0]?.evidence_json))).toMatchObject({
        confirmation: 'same-computer',
        termsDigest: pending.termsDigest,
      });
      expect(JSON.parse(String(audits[2]?.evidence_json))).toMatchObject({
        access: 'unrestricted',
        offerId: pending.offerId,
        confirmation: 'same-computer',
      });
      expect(await ownerRows(harness)).toEqual(ownerBefore);
    });
  });

  it("lets the accepted credential use the owner's view only where both its stored scopes and the scopes it presents cover the operation", async () => {
    await withOffers(async (harness) => {
      await seedCredential(harness, 'cred-agent');
      const pending = await offered(harness, 'cred-agent');
      const accepted = await accept(harness, {
        offerId: pending.offerId,
        termsDigest: pending.termsDigest,
      });
      if (accepted.kind !== 'accepted') throw new Error('expected an association');
      const representing = (
        requiredScopes: readonly string[],
        presented: readonly string[] = ['action:read', 'audit:read'],
      ) =>
        harness.write((context) =>
          resolveOwnerRepresentation(context, {
            access: harness.access,
            appendAudit: appendAuditFor(harness),
            now: at(financialStart + 2 * minute),
            principal: agentPrincipal('cred-agent', 1, presented),
            operationId: 'audit.read',
            requiredScopes,
            ownerId: String(enrolledHuman),
          }),
        );
      const uses = async () =>
        (await offerAudits(harness)).filter(
          (row) => row.event_type === 'identity.owner.association.used',
        ).length;
      expect(await representing(['audit:read'])).toMatchObject({
        kind: 'owner-association',
        associationId: accepted.associationId,
      });
      expect(await uses()).toBe(1);
      expect(
        await representing(['books:read'], ['action:read', 'audit:read', 'books:read']),
      ).toBeNull();
      expect(await representing(['audit:read'], ['action:read'])).toBeNull();
      await harness.execute(
        'UPDATE stendar_identity_credentials SET scopes_json = ? WHERE id = ?',
        [JSON.stringify(['action:read']), 'cred-agent'],
      );
      expect(await representing(['audit:read'])).toBeNull();
      expect(await representing(['action:read'])).toMatchObject({ kind: 'owner-association' });
      expect(await uses()).toBe(2);
    });
  });

  it('keeps a revoked or expired association inactive: no representation, no repeated acceptance, no new association and no new audit', async () => {
    await withOffers(async (harness) => {
      await seedCredential(harness, 'cred-revoked');
      await seedCredential(harness, 'cred-lapsed');
      const revoked = await offered(harness, 'cred-revoked');
      const revokedAcceptance = await accept(harness, {
        offerId: revoked.offerId,
        termsDigest: revoked.termsDigest,
        principal: agentPrincipal('cred-revoked'),
      });
      if (revokedAcceptance.kind !== 'accepted') throw new Error('expected an association');
      const ended = await harness.write((context) =>
        revokeOwnerCredentialAssociation(context, {
          access: harness.access,
          grant: grantFor('identity.owner.association.revoke'),
          appendAudit: appendAuditFor(harness),
          now: at(financialStart + 2 * minute),
          associationId: revokedAcceptance.associationId,
          expectedVersion: 1,
          ownerViewOperations: ownerView,
        }),
      );
      expect(ended).toMatchObject({ kind: 'revoked' });
      const previewed = await preview(harness, 'cred-lapsed', iso(financialStart + 3 * minute));
      if (previewed.kind !== 'previewed') throw new Error('expected terms');
      const lapsed = await offer(harness, {
        credentialId: 'cred-lapsed',
        termsDigest: previewed.termsDigest,
        expiresAt: iso(financialStart + 3 * minute),
      });
      if (lapsed.kind !== 'offered') throw new Error('expected an offer');
      const lapsedAcceptance = await accept(harness, {
        offerId: lapsed.offer.offerId,
        termsDigest: lapsed.offer.termsDigest,
        principal: agentPrincipal('cred-lapsed'),
      });
      expect(lapsedAcceptance.kind).toBe('accepted');
      const associationsBefore = await harness.query(
        'SELECT * FROM stendar_identity_credential_associations ORDER BY id',
      );
      const auditsBefore = await harness.query('SELECT id FROM stendar_audit_records');
      const later = at(financialStart + 4 * minute);
      for (const [credentialId, pendingOffer] of [
        ['cred-revoked', revoked],
        ['cred-lapsed', lapsed.offer],
      ] as const) {
        expect(
          await accept(harness, {
            offerId: pendingOffer.offerId,
            termsDigest: pendingOffer.termsDigest,
            principal: agentPrincipal(credentialId),
            when: later,
          }),
        ).toEqual({ kind: 'refused', reason: 'association-ended' });
        expect(
          await harness.write((context) =>
            resolveOwnerRepresentation(context, {
              access: harness.access,
              appendAudit: appendAuditFor(harness),
              now: later,
              principal: agentPrincipal(credentialId),
              operationId: 'audit.read',
              requiredScopes: ['audit:read'],
              ownerId: String(enrolledHuman),
            }),
          ),
        ).toBeNull();
      }
      expect(
        await harness.query('SELECT * FROM stendar_identity_credential_associations ORDER BY id'),
      ).toEqual(associationsBefore);
      expect(await harness.query('SELECT id FROM stendar_audit_records')).toEqual(auditsBefore);
    });
  });

  it('ends a waiting offer when the owner links the same credential with a limited association, and the offer stays ended after that association is revoked', async () => {
    await withOffers(async (harness) => {
      await seedCredential(harness, 'cred-agent');
      const pending = await offered(harness, 'cred-agent');
      const limited = await harness.write((context) =>
        createCredentialAssociation(context, {
          access: harness.access,
          grant: grantFor('identity.owner.association.create'),
          appendAudit: appendAuditFor(harness),
          now: at(financialStart + minute),
          credentialId: 'cred-agent',
          scopes: ['audit:read'],
          expiresAt: iso(financialStart + day),
          ownerViewOperations: ownerView,
        }),
      );
      if (limited.kind !== 'created') throw new Error('expected a limited association');
      expect(await offerState(harness, pending.offerId)).toBe('void');
      const audits = await offerAudits(harness);
      expect(audits.map((row) => [row.event_type, row.actor_id])).toEqual([
        ['identity.owner.association.offer.created', String(enrolledHuman)],
        ['identity.owner.association.offer.ended', String(enrolledHuman)],
        ['identity.owner.association.created', String(enrolledHuman)],
      ]);
      expect(JSON.parse(String(audits[1]?.evidence_json))).toMatchObject({
        offerId: pending.offerId,
        state: 'void',
        reason: 'credential-associated',
      });
      await harness.write((context) =>
        revokeOwnerCredentialAssociation(context, {
          access: harness.access,
          grant: grantFor('identity.owner.association.revoke'),
          appendAudit: appendAuditFor(harness),
          now: at(financialStart + 2 * minute),
          associationId: limited.association.associationId,
          expectedVersion: 1,
          ownerViewOperations: ownerView,
        }),
      );
      const auditsBefore = await harness.query('SELECT id FROM stendar_audit_records');
      expect(
        await accept(harness, {
          offerId: pending.offerId,
          termsDigest: pending.termsDigest,
          when: at(financialStart + 3 * minute),
        }),
      ).toEqual({ kind: 'refused', reason: 'not-pending' });
      expect(await offerState(harness, pending.offerId)).toBe('void');
      expect(
        await harness.query(
          'SELECT access, revoked_at IS NOT NULL AS ended FROM stendar_identity_credential_associations',
        ),
      ).toEqual([{ access: 'limited', ended: 1 }]);
      expect(await harness.query('SELECT id FROM stendar_audit_records')).toEqual(auditsBefore);
      await expect(
        harness.execute(
          "UPDATE stendar_identity_owner_association_offers SET state = 'pending', resolved_at = NULL WHERE id = ?",
          [pending.offerId],
        ),
      ).rejects.toThrow();
    });
  });

  it('refuses in storage any association for a credential while an offer to it waits, other than the one that offer makes', async () => {
    await withOffers(async (harness) => {
      await seedCredential(harness, 'cred-agent');
      const pending = await offered(harness, 'cred-agent');
      await expect(
        harness.execute(
          "INSERT INTO stendar_identity_credential_associations (id, principal_id, credential_kind, credential_ref, access, scopes_json, expires_at, created_at, decision_operation_id, decision_input_digest, version, updated_at, revoked_at) VALUES (?, ?, 'agent-credential', 'cred-agent', 'limited', ?, ?, ?, 'identity.owner.association.create', ?, 1, ?, NULL)",
          [
            `cra_${'1'.repeat(32)}`,
            String(enrolledHuman),
            JSON.stringify(['audit:read']),
            iso(financialStart + day),
            iso(financialStart + minute),
            'b'.repeat(64),
            iso(financialStart + minute),
          ],
        ),
      ).rejects.toThrow();
      expect(await offerState(harness, pending.offerId)).toBe('pending');
      expect(
        await accept(harness, { offerId: pending.offerId, termsDigest: pending.termsDigest }),
      ).toMatchObject({ kind: 'accepted' });
    });
  });

  it("lists only the owner's offers that still wait, so a lost offer can be found and withdrawn", async () => {
    await withOffers(async (harness) => {
      await seedCredential(harness, 'cred-agent');
      await seedCredential(harness, 'cred-other');
      const first = await offered(harness, 'cred-agent');
      const second = await offered(harness, 'cred-other');
      const listed = (credentialId?: string, when = now) =>
        harness.write((context) =>
          listOwnerAssociationOffers(context, {
            access: harness.access,
            grant: grantFor('identity.owner.association.offers.list'),
            now: when,
            ...(credentialId === undefined ? {} : { credentialId }),
          }),
        );
      expect((await listed()).offers.every(digestsItsTerms)).toBe(true);
      expect((await listed()).offers.map((entry) => entry.offerId).sort()).toEqual(
        [first.offerId, second.offerId].sort(),
      );
      expect((await listed('cred-other')).offers.map((entry) => entry.offerId)).toEqual([
        second.offerId,
      ]);
      await harness.write((context) =>
        withdrawAssociationOffer(context, {
          access: harness.access,
          grant: grantFor('identity.owner.association.offer.withdraw'),
          appendAudit: appendAuditFor(harness),
          now,
          offerId: first.offerId,
        }),
      );
      expect(await listed()).toEqual({
        offers: [matching.objectContaining({ offerId: second.offerId, state: 'pending' })],
        more: false,
      });
      expect(await listed(undefined, at(financialStart + 10 * minute))).toEqual({
        offers: [],
        more: false,
      });
      await expect(
        harness.write((context) =>
          listOwnerAssociationOffers(context, {
            access: harness.access,
            grant: grantFor(
              'identity.owner.association.offers.list',
              ownerSession(financialStart - minute, 'human-not-the-owner'),
            ),
            now,
          }),
        ),
      ).rejects.toBeInstanceOf(OwnerGrantWithdrawn);
    });
  });

  it('fills a page of waiting offers past expired ones and says more only when another waiting offer exists', async () => {
    await withOffers(async (harness) => {
      const offeredAt = async (credentialId: string, milliseconds: number) => {
        await seedCredential(harness, credentialId);
        const previewed = await preview(harness, credentialId);
        if (previewed.kind !== 'previewed') throw new Error('expected terms');
        const created = await offer(harness, {
          credentialId,
          termsDigest: previewed.termsDigest,
          principal: ownerSession(milliseconds - minute),
          when: at(milliseconds),
        });
        if (created.kind !== 'offered') throw new Error('expected an offer');
        return created.offer.offerId;
      };
      const listedAt = (milliseconds: number) =>
        harness.write((context) =>
          listOwnerAssociationOffers(context, {
            access: harness.access,
            grant: grantFor('identity.owner.association.offers.list'),
            now: at(milliseconds),
          }),
        );
      await offeredAt('cred-expiring', financialStart);
      const waiting: string[] = [];
      for (let index = 0; index < ASSOCIATION_OFFER_LIST_MAXIMUM; index += 1) {
        waiting.push(await offeredAt(`cred-waiting-${String(index)}`, financialStart + 5 * minute));
      }
      const afterFirstExpired = financialStart + 11 * minute;
      const full = await listedAt(afterFirstExpired);
      expect(full.offers.map((entry) => entry.offerId).toSorted()).toEqual(waiting.toSorted());
      expect(full.more).toBe(false);

      const extra = await offeredAt('cred-waiting-extra', financialStart + 6 * minute);
      const paged = await listedAt(afterFirstExpired);
      expect(paged.offers).toHaveLength(ASSOCIATION_OFFER_LIST_MAXIMUM);
      expect(paged.offers[0]?.offerId).toBe(extra);
      expect(paged.offers.every((entry) => entry.state === 'pending')).toBe(true);
      expect(paged.more).toBe(true);
    });
  }, 60_000);

  it('returns the first acceptance when the credential repeats it, and makes no second association', async () => {
    await withOffers(async (harness) => {
      await seedCredential(harness, 'cred-agent');
      const pending = await offered(harness, 'cred-agent');
      const first = await accept(harness, {
        offerId: pending.offerId,
        termsDigest: pending.termsDigest,
      });
      const repeated = await accept(harness, {
        offerId: pending.offerId,
        termsDigest: pending.termsDigest,
        when: at(financialStart + 20 * minute),
      });
      expect(first.kind).toBe('accepted');
      expect(repeated).toEqual(first);
      expect(
        await harness.query('SELECT id FROM stendar_identity_credential_associations'),
      ).toHaveLength(1);
    });
  });

  it('keeps the offer pending on a wrong digest, refuses another credential, and ends the offer once ten minutes pass', async () => {
    await withOffers(async (harness) => {
      await seedCredential(harness, 'cred-agent');
      await seedCredential(harness, 'cred-other');
      const pending = await offered(harness, 'cred-agent');
      expect(
        await accept(harness, { offerId: pending.offerId, termsDigest: 'c'.repeat(64) }),
      ).toEqual({ kind: 'refused', reason: 'terms-digest-mismatch' });
      expect(await offerState(harness, pending.offerId)).toBe('pending');
      expect(
        await accept(harness, {
          offerId: pending.offerId,
          termsDigest: pending.termsDigest,
          principal: agentPrincipal('cred-other'),
        }),
      ).toEqual({ kind: 'refused', reason: 'unknown' });
      expect(
        await accept(harness, {
          offerId: pending.offerId,
          termsDigest: pending.termsDigest,
          when: at(financialStart + 10 * minute),
        }),
      ).toEqual({ kind: 'refused', reason: 'expired' });
      expect(await offerState(harness, pending.offerId)).toBe('expired');
      expect(
        await harness.query('SELECT id FROM stendar_identity_credential_associations'),
      ).toEqual([]);
    });
  });

  it('voids the offer when the owner, the credential or the shown operations change before acceptance', async () => {
    await withOffers(async (harness) => {
      await seedCredential(harness, 'cred-owner');
      await seedCredential(harness, 'cred-revoked');
      await seedCredential(harness, 'cred-view');
      const ownerChange = await offered(harness, 'cred-owner');
      const credentialChange = await offered(harness, 'cred-revoked');
      const viewChange = await offered(harness, 'cred-view');
      await harness.execute(
        'UPDATE stendar_identity_credentials SET revoked_at = ?, revocation_version = 2 WHERE id = ?',
        [iso(financialStart), 'cred-revoked'],
      );
      expect(
        await accept(harness, {
          offerId: credentialChange.offerId,
          termsDigest: credentialChange.termsDigest,
          principal: agentPrincipal('cred-revoked'),
        }),
      ).toEqual({ kind: 'refused', reason: 'credential-ended' });
      expect(
        await accept(harness, {
          offerId: viewChange.offerId,
          termsDigest: viewChange.termsDigest,
          principal: agentPrincipal('cred-view'),
          operations: [
            ...ownerView,
            { operationId: 'action.show', requiredScopes: ['action:read'] },
          ],
        }),
      ).toEqual({ kind: 'refused', reason: 'terms-changed' });
      await harness.execute('UPDATE stendar_identity_humans SET authority_epoch = 2 WHERE id = ?', [
        String(enrolledHuman),
      ]);
      expect(
        await accept(harness, {
          offerId: ownerChange.offerId,
          termsDigest: ownerChange.termsDigest,
          principal: agentPrincipal('cred-owner'),
        }),
      ).toEqual({ kind: 'refused', reason: 'owner-changed' });
      for (const ended of [ownerChange, credentialChange, viewChange]) {
        expect(await offerState(harness, ended.offerId)).toBe('void');
      }
      expect(
        await harness.query('SELECT id FROM stendar_identity_credential_associations'),
      ).toEqual([]);
    });
  });

  it('refuses an offer without a fresh login, for changed terms, for an automation credential, a past expiry, a second pending offer or an associated credential', async () => {
    await withOffers(async (harness) => {
      await seedCredential(harness, 'cred-agent');
      await seedCredential(harness, 'cred-automation', 'automation');
      const previewed = await preview(harness, 'cred-agent');
      if (previewed.kind !== 'previewed') throw new Error('expected terms');
      const digest = previewed.termsDigest;
      const refusals = [
        await offer(harness, {
          credentialId: 'cred-agent',
          termsDigest: digest,
          principal: ownerSession(financialStart - 2 * minute - 1),
        }),
        await offer(harness, { credentialId: 'cred-agent', termsDigest: 'd'.repeat(64) }),
        await offer(harness, {
          credentialId: 'cred-agent',
          termsDigest: digest,
          expiresAt: null,
        }),
        await offer(harness, { credentialId: 'cred-automation', termsDigest: digest }),
        await offer(harness, {
          credentialId: 'cred-agent',
          termsDigest: digest,
          expiresAt: iso(financialStart),
        }),
      ];
      const pending = await offer(harness, { credentialId: 'cred-agent', termsDigest: digest });
      refusals.push(await offer(harness, { credentialId: 'cred-agent', termsDigest: digest }));
      if (pending.kind !== 'offered') throw new Error('expected an offer');
      await accept(harness, { offerId: pending.offer.offerId, termsDigest: digest });
      refusals.push(await offer(harness, { credentialId: 'cred-agent', termsDigest: digest }));
      expect(refusals.map((refusal) => refusal.kind === 'refused' && refusal.reason)).toEqual([
        'presence-not-fresh',
        'terms-changed',
        'terms-changed',
        'credential-not-an-agent',
        'expiry-not-in-future',
        'offer-pending',
        'already-associated',
      ]);
    });
  });

  it('lets the owner replace an offer whose ten minutes have passed', async () => {
    await withOffers(async (harness) => {
      await seedCredential(harness, 'cred-agent');
      const first = await offered(harness, 'cred-agent');
      const previewed = await preview(harness, 'cred-agent');
      if (previewed.kind !== 'previewed') throw new Error('expected terms');
      const second = await offer(harness, {
        credentialId: 'cred-agent',
        termsDigest: previewed.termsDigest,
        principal: ownerSession(financialStart + 10 * minute),
        when: at(financialStart + 11 * minute),
      });
      expect(second).toMatchObject({ kind: 'offered', offer: { state: 'pending' } });
      expect(await offerState(harness, first.offerId)).toBe('expired');
    });
  });

  it('refuses every offer decision to a human who is not the owner, and commits nothing', async () => {
    await withOffers(async (harness) => {
      await seedCredential(harness, 'cred-agent');
      const previewed = await preview(harness, 'cred-agent');
      if (previewed.kind !== 'previewed') throw new Error('expected terms');
      const stranger = ownerSession(financialStart - minute, 'human-not-the-owner');
      await expect(
        offer(harness, {
          credentialId: 'cred-agent',
          termsDigest: previewed.termsDigest,
          principal: stranger,
        }),
      ).rejects.toBeInstanceOf(OwnerGrantWithdrawn);
      expect(
        await harness.query('SELECT id FROM stendar_identity_owner_association_offers'),
      ).toEqual([]);
      expect(await offerAudits(harness)).toEqual([]);
    });
  });

  it('lets the owner read and withdraw a pending offer, after which the credential cannot accept it', async () => {
    await withOffers(async (harness) => {
      await seedCredential(harness, 'cred-agent');
      const pending = await offered(harness, 'cred-agent');
      const read = await harness.write((context) =>
        readOwnerAssociationOffer(context, {
          access: harness.access,
          grant: grantFor('identity.owner.association.offer.read'),
          now,
          offerId: pending.offerId,
        }),
      );
      expect(read).toMatchObject({ kind: 'found', offer: { offerId: pending.offerId } });
      const withdrawn = await harness.write((context) =>
        withdrawAssociationOffer(context, {
          access: harness.access,
          grant: grantFor('identity.owner.association.offer.withdraw'),
          appendAudit: appendAuditFor(harness),
          now,
          offerId: pending.offerId,
        }),
      );
      expect(withdrawn).toMatchObject({ kind: 'withdrawn', offer: { state: 'withdrawn' } });
      expect(withdrawn.kind === 'withdrawn' && offersTermsAs('withdrawn')(withdrawn)).toBe(true);
      expect(
        await accept(harness, { offerId: pending.offerId, termsDigest: pending.termsDigest }),
      ).toEqual({ kind: 'refused', reason: 'not-pending' });
    });
  });

  it('keeps every offer, and lets an offer settle only once', async () => {
    await withOffers(async (harness) => {
      await seedCredential(harness, 'cred-agent');
      const pending = await offered(harness, 'cred-agent');
      await expect(
        harness.execute('DELETE FROM stendar_identity_owner_association_offers WHERE id = ?', [
          pending.offerId,
        ]),
      ).rejects.toThrow();
      await accept(harness, { offerId: pending.offerId, termsDigest: pending.termsDigest });
      await expect(
        harness.execute(
          "UPDATE stendar_identity_owner_association_offers SET state = 'withdrawn' WHERE id = ?",
          [pending.offerId],
        ),
      ).rejects.toThrow();
      expect(await offerState(harness, pending.offerId)).toBe('accepted');
    });
  });

  it('refuses to give scopes to an unrestricted association, which only narrows by expiry or revocation', async () => {
    await withOffers(async (harness) => {
      await seedCredential(harness, 'cred-agent');
      const pending = await offered(harness, 'cred-agent');
      const accepted = await accept(harness, {
        offerId: pending.offerId,
        termsDigest: pending.termsDigest,
      });
      if (accepted.kind !== 'accepted') throw new Error('expected an association');
      const restricted = await harness.write((context) =>
        restrictCredentialAssociation(context, {
          access: harness.access,
          grant: grantFor('identity.owner.association.restrict'),
          appendAudit: appendAuditFor(harness),
          now: at(financialStart + 2 * minute),
          associationId: accepted.associationId,
          expectedVersion: 1,
          scopes: ['audit:read'],
          ownerViewOperations: ownerView,
        }),
      );
      expect(restricted).toEqual({ kind: 'refused', reason: 'not-narrower' });
    });
  });

  it('serves the offer and its acceptance only to agent credentials, and never to a human session', async () => {
    const unused = () => Promise.reject(new Error('not used'));
    const operations = createOwnerAssociationOperations({
      create: unused,
      list: unused,
      restrict: unused,
      revoke: unused,
      previewOffer: unused,
      createOffer: unused,
      readOffer: unused,
      listOffers: unused,
      withdrawOffer: unused,
      inspectOffer: () => Promise.resolve({ kind: 'inspected', offer: null }),
      acceptOffer: () => Promise.resolve({ kind: 'refused', reason: 'unknown' }),
      now: () => financialStart,
    });
    const handlerOf = (operationId: string) => {
      const operation = operations.find((entry) => entry.contract.operationId === operationId);
      if (operation === undefined) throw new Error(`expected ${operationId}`);
      return operation.handler as (input: unknown, context: unknown) => Promise<unknown>;
    };
    expect(ownerAssociationOfferAcceptContract.access).toMatchObject({
      audience: 'non-human',
      principalClass: 'agent-or-automation',
    });
    expect(ownerAssociationOfferInspectContract.access.audience).toBe('non-human');
    expect(ownerAssociationOfferCreateContract.access).toMatchObject({
      audience: 'human',
      presence: 'fresh-human-presence',
    });
    await expect(
      handlerOf(ownerAssociationOfferInspectContract.operationId)({}, agentPrincipal('cred-agent')),
    ).resolves.toEqual({ kind: 'none' });
    await expect(
      handlerOf(ownerAssociationOfferAcceptContract.operationId)(
        { offerId: `cao_${'0'.repeat(32)}`, termsDigest: 'e'.repeat(64) },
        ownerSession(),
      ),
    ).rejects.toBeInstanceOf(TypeError);
  });
});
