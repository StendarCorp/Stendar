import { Buffer } from 'node:buffer';
import { afterEach, describe, expect, it } from 'vitest';
import { matching } from '../../tests/matchers.js';
import { canonicalJsonSha256, canonicalJsonStringify } from '@stendar/control/contracts';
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
  type OwnerDecisionOperation,
} from '@stendar/control/identity/owner/credential-association-programs';
import { CREDENTIAL_ASSOCIATION_PERSISTENCE_DEFINITIONS } from '@stendar/control/identity/owner/credential-associations';
import {
  createOwnerAssociationOperations,
  ownerAssociationOfferAcceptContract,
  ownerAssociationOfferCreateContract,
  ownerAssociationOfferInspectContract,
} from '@stendar/control/identity/owner/operations';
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

const ownerReads = [
  { operationId: 'approvals.read', requiredScopes: ['action:read'] },
  { operationId: 'books.balances', requiredScopes: ['books:read'] },
];

const ownerDecisions: readonly OwnerDecisionOperation[] = [
  { operationId: 'action.clear-hold', requiredScopes: ['action:read'], ownerConfirms: 'always' },
  { operationId: 'emergency.resume', requiredScopes: ['audit:read'], ownerConfirms: 'always' },
  {
    operationId: 'approvals.set',
    requiredScopes: ['action:read'],
    ownerConfirms: 'when-it-widens',
  },
  { operationId: 'books.close', requiredScopes: ['books:write'], ownerConfirms: 'always' },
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
      ownerReadOperations: ownerReads,
      ownerDecisionOperations: ownerDecisions,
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
      ownerReadOperations: ownerReads,
      ownerDecisionOperations: ownerDecisions,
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
    readonly decisions?: readonly OwnerDecisionOperation[];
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
      ownerReadOperations: ownerReads,
      ownerDecisionOperations: input.decisions ?? ownerDecisions,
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

const ownerRows = (harness: FinancialHarness) =>
  harness.query('SELECT * FROM stendar_identity_owner ORDER BY rowid');

describe('owner association offers', () => {
  it('shows the owner every owner-view operation and owner decision the credential can use, which decisions still ask the owner, and offers exactly those terms to that credential for ten minutes', async () => {
    await withOffers(async (harness) => {
      await seedCredential(harness, 'cred-agent');
      const previewed = await preview(harness, 'cred-agent');
      expect(previewed).toMatchObject({
        kind: 'previewed',
        terms: {
          ownerId: String(enrolledHuman),
          credentialId: 'cred-agent',
          agentId: 'principal-cred-agent',
          credentialScopes: ['action:read', 'audit:read'],
          access: 'unrestricted',
          expiresAt: iso(financialStart + 30 * day),
          ownerView: ['action.list', 'audit.read'],
          ownerDecisions: [
            { operationId: 'action.clear-hold', ownerConfirms: 'always' },
            {
              operationId: 'approvals.set',
              ownerConfirms: 'when-it-widens',
            },
            { operationId: 'emergency.resume', ownerConfirms: 'always' },
          ],
        },
      });
      if (previewed.kind !== 'previewed') return;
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

  it('makes the association only when the credential accepts the same terms, attributes the offer to the owner and the acceptance to the agent, and leaves the owner unchanged', async () => {
    await withOffers(async (harness) => {
      await seedCredential(harness, 'cred-agent');
      const ownerBefore = await ownerRows(harness);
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
            after: null,
            ...(credentialId === undefined ? {} : { credentialId }),
          }),
        );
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
        nextAfter: null,
      });
      expect(await listed(undefined, at(financialStart + 10 * minute))).toEqual({
        offers: [],
        nextAfter: null,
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
            after: null,
          }),
        ),
      ).rejects.toBeInstanceOf(OwnerGrantWithdrawn);
    });
  });

  it('fills a page of waiting offers past expired ones, and a reader who follows nextAfter sees each waiting offer once', async () => {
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
      const listedAt = (
        milliseconds: number,
        after: { readonly createdAt: string; readonly offerId: string } | null = null,
      ) =>
        harness.write((context) =>
          listOwnerAssociationOffers(context, {
            access: harness.access,
            grant: grantFor('identity.owner.association.offers.list'),
            now: at(milliseconds),
            after,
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
      expect(full.nextAfter).toBeNull();

      const extra = await offeredAt('cred-waiting-extra', financialStart + 6 * minute);
      const paged = await listedAt(afterFirstExpired);
      expect(paged.offers).toHaveLength(ASSOCIATION_OFFER_LIST_MAXIMUM);
      expect(paged.offers[0]?.offerId).toBe(extra);
      expect(paged.offers.every((entry) => entry.state === 'pending')).toBe(true);
      expect(paged.nextAfter).not.toBeNull();
      const rest = await listedAt(afterFirstExpired, paged.nextAfter);
      expect(rest.nextAfter).toBeNull();
      const seen = [...paged.offers, ...rest.offers].map((entry) => entry.offerId);
      expect(seen.toSorted()).toEqual([...waiting, extra].toSorted());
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

  it('voids the offer when the owner, the credential, the shown operations or the shown owner decisions change before acceptance', async () => {
    await withOffers(async (harness) => {
      await seedCredential(harness, 'cred-owner');
      await seedCredential(harness, 'cred-revoked');
      await seedCredential(harness, 'cred-view');
      await seedCredential(harness, 'cred-decide');
      const ownerChange = await offered(harness, 'cred-owner');
      const credentialChange = await offered(harness, 'cred-revoked');
      const viewChange = await offered(harness, 'cred-view');
      const decisionChange = await offered(harness, 'cred-decide');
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
      expect(
        await accept(harness, {
          offerId: decisionChange.offerId,
          termsDigest: decisionChange.termsDigest,
          principal: agentPrincipal('cred-decide'),
          decisions: ownerDecisions.map((decision) =>
            decision.operationId === 'emergency.resume'
              ? { ...decision, ownerConfirms: 'when-it-widens' }
              : decision,
          ),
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
      for (const ended of [ownerChange, credentialChange, viewChange, decisionChange]) {
        expect(await offerState(harness, ended.offerId)).toBe('void');
      }
      expect(
        await harness.query('SELECT id FROM stendar_identity_credential_associations'),
      ).toEqual([]);
    });
  });

  it.each([1, 2] as const)(
    'still reads an offer whose terms were written at revision %i, before everything a link opens was listed, and ends it when the agent accepts, since the owner never saw the rest',
    async (revision) => {
      await withOffers(async (harness) => {
        await seedCredential(harness, 'cred-agent');
        const previewed = await preview(harness, 'cred-agent');
        if (previewed.kind !== 'previewed') throw new Error('expected terms');
        if (previewed.terms.revision !== 3) throw new Error('expected current terms');
        const { ownerDecisions, ownerReads: _reads, ...earlier } = previewed.terms;
        const firstTerms =
          revision === 1 ? { ...earlier, revision } : { ...earlier, revision, ownerDecisions };
        const stored = await harness.write((context) =>
          insertAssociationOffer(context, {
            access: harness.access,
            principalId: enrolledHuman,
            credentialKind: 'agent-credential',
            credentialRef: 'cred-agent',
            offerAccess: 'unrestricted',
            expiresAt: firstTerms.expiresAt,
            termsJson: canonicalJsonStringify(firstTerms),
            termsDigest: canonicalJsonSha256(firstTerms),
            confirmation: 'same-computer',
            ownerAuthorityEpoch: firstTerms.ownerAuthorityEpoch,
            createdAt: iso(financialStart),
            offerExpiresAt: iso(financialStart + 10 * minute),
            decisionOperationId: 'identity.owner.association.offer.create',
            decisionInputDigest: canonicalJsonSha256({ credentialId: 'cred-agent' }),
          }),
        );
        expect(
          await harness.write((context) =>
            readOwnerAssociationOffer(context, {
              access: harness.access,
              grant: grantFor('identity.owner.association.offer.read'),
              now,
              offerId: stored.id,
            }),
          ),
        ).toMatchObject({ kind: 'found', offer: { terms: firstTerms, state: 'pending' } });
        expect(
          await accept(harness, {
            offerId: stored.id,
            termsDigest: canonicalJsonSha256(firstTerms),
          }),
        ).toEqual({ kind: 'refused', reason: 'terms-changed' });
        expect(await offerState(harness, stored.id)).toBe('void');
        expect(
          await harness.query('SELECT id FROM stendar_identity_credential_associations'),
        ).toEqual([]);
      });
    },
  );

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

  it('cuts the list of waiting asks to fit the output limit, and a reader who follows nextAfter reads every ask once', async () => {
    const unused = () => Promise.reject(new Error('not used'));
    const asks = Array.from({ length: 150 }, (_, index) => ({
      id: `oco_${index.toString(16).padStart(32, '0')}`,
      ownerId: String(enrolledHuman),
      associationId: `cra_${'a'.repeat(32)}`,
      credentialId: 'cred-agent',
      credentialRevocationVersion: 1,
      agentId: 'principal-cred-agent',
      operationId: 'authority.approval-settings.set',
      inputJson: JSON.stringify({ note: 'x'.repeat(15_000) }),
      inputDigest: 'd'.repeat(64),
      judgedFactJson: '{"kind":"read","value":{"kind":"set"}}',
      createdAt: iso(financialStart + Math.floor(index / 3) * 1000),
      expiresAt: iso(financialStart + 10 * minute),
      state: 'pending' as const,
      resolvedAt: null,
    }));
    const newestFirst = asks.toSorted((left, right) =>
      left.createdAt === right.createdAt
        ? right.id.localeCompare(left.id)
        : right.createdAt.localeCompare(left.createdAt),
    );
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
      inspectOffer: unused,
      acceptOffer: unused,
      listConfirmations: ({ after }) => {
        const remaining =
          after === null
            ? newestFirst
            : newestFirst.filter(
                (ask) =>
                  ask.createdAt < after.createdAt ||
                  (ask.createdAt === after.createdAt && ask.id < after.confirmationId),
              );
        const page = remaining.slice(0, 100);
        const last = page.at(-1);
        return Promise.resolve({
          kind: 'listed' as const,
          confirmations: page,
          nextAfter:
            remaining.length > 100 && last !== undefined
              ? { createdAt: last.createdAt, confirmationId: last.id }
              : null,
        });
      },
      settleConfirmation: unused,
      invokeAsOwner: unused,
      now: () => financialStart,
    });
    const listing = operations.find(
      (entry) => entry.contract.operationId === 'identity.owner.confirmations.list',
    );
    if (listing === undefined) throw new Error('expected the asks list');
    const handler = listing.handler as (
      input: unknown,
      context: unknown,
      grant: unknown,
    ) => Promise<{
      readonly confirmations: readonly { readonly confirmationId: string }[];
      readonly nextAfter: unknown;
    }>;
    const seen: string[] = [];
    let after: unknown;
    let pages = 0;
    do {
      const page = await handler(
        after === undefined ? {} : { after },
        ownerSession(),
        grantFor('identity.owner.confirmations.list'),
      );
      expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(240_000);
      expect(page.confirmations.length).toBeGreaterThan(0);
      seen.push(...page.confirmations.map((ask) => ask.confirmationId));
      after = page.nextAfter ?? undefined;
      pages += 1;
    } while (after !== undefined);
    expect(pages).toBeGreaterThan(2);
    expect(seen).toEqual(newestFirst.map((ask) => ask.id));
  });

  const waitingAsk = {
    id: `oco_${'c'.repeat(32)}`,
    ownerId: String(enrolledHuman),
    associationId: `cra_${'a'.repeat(32)}`,
    credentialId: 'cred-agent',
    credentialRevocationVersion: 1,
    agentId: 'principal-cred-agent',
    operationId: 'authority.card-approval-cap.set',
    inputJson: '{"cap":{"amount":"200","kind":"bounded"},"expectedVersion":1}',
    inputDigest: 'd'.repeat(64),
    judgedFactJson: '{"kind":"read","value":{"kind":"set"}}',
    createdAt: iso(financialStart),
    expiresAt: iso(financialStart + 10 * minute),
    state: 'pending' as const,
    resolvedAt: null,
  };

  it.each([
    [
      'ran the change',
      { kind: 'succeeded', resultKind: 'set' },
      { kind: 'confirmed', state: 'confirmed' },
    ],
    [
      'refused the change',
      { kind: 'refused', code: 'version_conflict' },
      { kind: 'not-applied', state: 'confirmed' },
    ],
    [
      'ran the change but its output was too large to return',
      { kind: 'refused', code: 'OUTPUT_TOO_LARGE' },
      { kind: 'not-applied', state: 'pending' },
    ],
    [
      'ran the change but its output failed the contract',
      { kind: 'rejected', code: 'OUTPUT_INVALID' },
      { kind: 'not-applied', state: 'pending' },
    ],
    ['failed with no answer', { kind: 'failed' }, { kind: 'not-applied', state: 'pending' }],
    [
      'refused the answer because the judged state moved',
      { kind: 'rejected', code: 'OWNER_CONFIRMATION_REQUIRED', reason: 'state-changed' },
      { kind: 'rejected', reason: 'state-changed' },
    ],
    [
      "refused before the change because a stored record it reads can't be read",
      { kind: 'rejected', code: 'OPERATION_UNAVAILABLE', reason: 'stored-record-unreadable' },
      { kind: 'rejected', reason: 'stored-record-unreadable' },
    ],
    [
      'refused before the change for another reason',
      { kind: 'rejected', code: 'INPUT_INVALID' },
      { kind: 'rejected', reason: 'not-answered' },
    ],
  ] as const)(
    "answers the owner from the confirmed change's own outcome when it %s, without reading the ask again",
    async (_case, invocation, expected) => {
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
        inspectOffer: unused,
        acceptOffer: unused,
        listConfirmations: () => Promise.resolve({ kind: 'clock-uncertain' as const }),
        settleConfirmation: () =>
          Promise.resolve({ kind: 'answerable' as const, confirmation: waitingAsk }),
        invokeAsOwner: () => Promise.resolve(invocation),
        now: () => financialStart,
      });
      const confirming = operations.find(
        (entry) => entry.contract.operationId === 'identity.owner.confirmation.confirm',
      );
      if (confirming === undefined) throw new Error('expected the confirm operation');
      const handler = confirming.handler as (
        input: unknown,
        context: unknown,
        grant: unknown,
      ) => Promise<Record<string, unknown>>;
      const answered = await handler(
        { confirmationId: waitingAsk.id, inputDigest: waitingAsk.inputDigest },
        ownerSession(),
        grantFor('identity.owner.confirmation.confirm'),
      );

      expect(confirming.contract.output.safeParse(answered).success).toBe(true);
      if (expected.kind === 'rejected') {
        expect(answered).toEqual(expected);
        return;
      }
      expect(answered).toEqual({
        kind: expected.kind,
        confirmation: matching.objectContaining({
          confirmationId: waitingAsk.id,
          state: expected.state,
        }),
        invocation,
      });
    },
  );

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
      listConfirmations: unused,
      settleConfirmation: unused,
      invokeAsOwner: unused,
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
