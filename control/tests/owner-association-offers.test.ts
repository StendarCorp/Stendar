import { afterEach, describe, expect, it } from 'vitest';
import { appendAuditRecord, makeAuditPersistence } from '@stendar/control/audit/assembly';
import {
  HumanSessionPrincipalContextSchema,
  NonHumanCredentialPrincipalContextSchema,
} from '@stendar/control/contracts/domain-envelopes';
import {
  acceptOfferForCredential,
  createAssociationOffer,
  inspectOfferForCredential,
  previewAssociationOffer,
  readOwnerAssociationOffer,
  withdrawAssociationOffer,
} from '@stendar/control/identity/owner/association-offer-programs';
import { ASSOCIATION_OFFER_PERSISTENCE_DEFINITIONS } from '@stendar/control/identity/owner/association-offers';
import { OwnerGrantWithdrawn } from '@stendar/control/identity/owner/assembly';
import {
  resolveOwnerRepresentation,
  restrictCredentialAssociation,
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

const agentPrincipal = (credentialId: string, revocationVersion = 1) =>
  NonHumanCredentialPrincipalContextSchema.parse({
    kind: 'non-human-credential',
    principalId: `principal-${credentialId}`,
    principalKind: 'agent',
    credentialId,
    expiresAt: iso(financialStart + 60 * day),
    revocationVersion,
    workspaceId: 'default',
    scopes: ['action:read', 'audit:read'],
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

const ownerRows = (harness: FinancialHarness) =>
  harness.query('SELECT * FROM stendar_identity_owner ORDER BY rowid');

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
          credentialScopes: ['action:read', 'audit:read'],
          access: 'unrestricted',
          expiresAt: iso(financialStart + 30 * day),
          ownerView: ['action.list', 'audit.read'],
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

  it("lets the accepted credential use the owner's view for any operation within its own scopes, and nothing beyond them", async () => {
    await withOffers(async (harness) => {
      await seedCredential(harness, 'cred-agent');
      const pending = await offered(harness, 'cred-agent');
      const accepted = await accept(harness, {
        offerId: pending.offerId,
        termsDigest: pending.termsDigest,
      });
      if (accepted.kind !== 'accepted') throw new Error('expected an association');
      const representing = (requiredScopes: readonly string[]) =>
        harness.write((context) =>
          resolveOwnerRepresentation(context, {
            access: harness.access,
            appendAudit: appendAuditFor(harness),
            now: at(financialStart + 2 * minute),
            principal: agentPrincipal('cred-agent'),
            operationId: 'audit.read',
            requiredScopes,
            ownerId: String(enrolledHuman),
          }),
        );
      expect(await representing(['audit:read'])).toMatchObject({
        kind: 'owner-association',
        associationId: accepted.associationId,
      });
      expect(await representing(['books:read'])).toBeNull();
    });
  });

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
