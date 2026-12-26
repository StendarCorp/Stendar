import { afterEach, describe, expect, it } from 'vitest';
import * as fc from 'fast-check';
import { canonicalJsonStringify } from '@stendar/control/contracts';
import { ASSOCIATION_OFFER_PERSISTENCE_DEFINITIONS } from '@stendar/control/identity/owner/association-offers';
import {
  OWNER_CONFIRMATION_JUDGED_FACT_DEFINITIONS,
  OWNER_CONFIRMATION_LIFETIME_MILLISECONDS,
  OWNER_CONFIRMATION_PERSISTENCE_DEFINITIONS,
  askStandingAt,
  listStandingOwnerConfirmations,
  readOwnerConfirmation,
  requestOwnerConfirmation,
} from '@stendar/control/identity/owner/confirmations';
import {
  CREDENTIAL_ASSOCIATION_PERSISTENCE_DEFINITIONS,
  insertCredentialAssociation,
  revokeCredentialAssociation,
} from '@stendar/control/identity/owner/credential-associations';
import { openAt, openAtSql } from '@stendar/control/identity/owner/standing';
import {
  createCredentialOwner,
  decisionReference,
} from '@stendar/control/identity/credentials/assembly';
import {
  enrolledHuman,
  financialStart,
  removeFinancialDatabases,
  withFinancialDatabase,
} from './support/coordination-financial-harness.js';

afterEach(removeFinancialDatabases);

const iso = (milliseconds: number) => new Date(milliseconds).toISOString();
const pad = (value: number, width = 2) => String(value).padStart(width, '0');
const hour = 3_600_000;

const instant = fc.integer({ min: financialStart - 48 * hour, max: financialStart + 48 * hour });
const endText = (ends: number) =>
  fc.oneof(
    fc.constant(iso(ends)),
    fc.integer({ min: -14, max: 14 }).map((offsetHours) => {
      const local = new Date(ends + offsetHours * hour).toISOString().slice(0, 23);
      const sign = offsetHours < 0 ? '-' : '+';
      return `${local}${sign}${pad(Math.abs(offsetHours))}:00`;
    }),
    fc.constant(iso(ends).slice(0, 23)),
    fc.constant(iso(ends).replace('T', ' ')),
    fc.constant(`${iso(ends).slice(0, 19)}Z`),
    fc.constant(iso(ends).slice(0, 10)),
    fc.constant(String(2440587.5 + ends / 86_400_000)),
    fc.constant(iso(ends).replace(/T\d\d/u, 'T24')),
    fc.string({ maxLength: 30 }),
  );
const endAndNow = instant.chain((ends) =>
  fc.record({
    endsAt: fc.option(endText(ends), { nil: null, freq: 8 }),
    now: fc.oneof(fc.constant(ends), fc.constant(ends - 1), fc.constant(ends + 1), instant),
  }),
);

describe('whether an ask, an offer or a link stands at an instant', () => {
  it('is decided the same way by the code and by the query, on generated ends and instants', async () => {
    await withFinancialDatabase(async (harness) => {
      await fc.assert(
        fc.asyncProperty(endAndNow, async ({ endsAt, now }) => {
          const [row] = await harness.query(
            `SELECT ${openAtSql('ends.at')} AS open FROM (SELECT ? AS at) AS ends`,
            [now, endsAt],
          );
          expect(row?.open === 1).toBe(openAt(endsAt, now));
        }),
        { numRuns: 2000 },
      );
    });
  });

  it('is never handed an end in another form: each writer stores the canonical time or refuses the end', async () => {
    await withFinancialDatabase(async (harness) => {
      await harness.write((context) => {
        for (const definition of CREDENTIAL_ASSOCIATION_PERSISTENCE_DEFINITIONS) {
          harness.access.execute(context, definition.createStatement);
        }
      });
      const issuer = createCredentialOwner({ access: harness.access, scopes: ['audit:read'] });
      let run = 0;
      await fc.assert(
        fc.asyncProperty(
          fc
            .integer({ min: financialStart + hour, max: financialStart + 48 * hour })
            .chain(endText),
          async (endsAt) => {
            run += 1;
            const stored = await harness.write((context) => {
              const issued = issuer.issueCredential(context, {
                kind: 'agent',
                displayName: `Agent ${String(run)}`,
                decidingHumanId: enrolledHuman,
                decisionReference: decisionReference(`decision-${String(run)}`),
                scopes: ['audit:read'],
                issuedAt: iso(financialStart),
                expiresAt: endsAt,
              });
              if (issued.kind !== 'issued') return { credential: null, link: null };
              const [credential] = harness.access.queryRows(
                context,
                'SELECT expires_at FROM stendar_identity_credentials WHERE id = ?',
                [issued.credential.id],
              );
              const linkWith = () =>
                insertCredentialAssociation(context, {
                  access: harness.access,
                  principalId: enrolledHuman,
                  credentialKind: 'agent-credential',
                  credentialRef: issued.credential.id,
                  associationAccess: 'limited',
                  scopes: ['audit:read'],
                  expiresAt: endsAt,
                  createdAt: iso(financialStart),
                  decisionOperationId: 'identity.owner.association.add',
                  decisionInputDigest: 'b'.repeat(64),
                }).expiresAt;
              const parsed = Date.parse(endsAt);
              const canonical = Number.isFinite(parsed) && iso(parsed) === endsAt;
              if (!canonical) expect(linkWith).toThrow();
              const link = canonical ? linkWith() : null;
              return { credential: String(credential?.expires_at), link };
            });
            for (const end of [stored.credential, stored.link]) {
              if (end === null) continue;
              expect(end).toBe(new Date(Date.parse(end)).toISOString());
              expect(openAt(end, financialStart)).toBe(true);
            }
          },
        ),
        { numRuns: 300 },
      );
    });
  });

  it('lists exactly the asks that the code finds still waiting, as the ask, the link and the credential change', async () => {
    await withFinancialDatabase(async (harness) => {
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
      const asked = financialStart;
      const askEnds = asked + OWNER_CONFIRMATION_LIFETIME_MILLISECONDS;
      const near = (ends: number) =>
        fc.oneof(fc.constant(ends - 1), fc.constant(ends), fc.constant(ends + 1));
      let run = 0;
      await fc.assert(
        fc.asyncProperty(
          fc.record({
            now: fc.oneof(near(askEnds), fc.integer({ min: asked, max: askEnds + hour })),
            linkEnds: fc.option(fc.integer({ min: asked + 1, max: askEnds + hour }).map(iso), {
              nil: null,
            }),
            linkRevoked: fc.boolean(),
            linkLimited: fc.boolean(),
            credentialEnds: endText(askEnds - 30_000),
            credentialRevoked: fc.boolean(),
            credentialVersion: fc.constantFrom(1, 2),
            settled: fc.boolean(),
          }),
          async (shape) => {
            run += 1;
            const credentialId = `cred-standing-${String(run)}`;
            const principalId = `principal-standing-${String(run)}`;
            const confirmationId = await harness.write((context) => {
              harness.access.execute(
                context,
                "INSERT INTO stendar_identity_non_human_principals (id, kind, display_name, deciding_human_id, decision_reference, created_at, revocation_version, workspace_id) VALUES (?, 'agent', 'Agent', ?, 'decision-seeded', ?, 1, 'default')",
                [principalId, enrolledHuman, iso(asked)],
              );
              harness.access.execute(
                context,
                'INSERT INTO stendar_identity_credentials (id, principal_id, verifier, scopes_json, expires_at, issued_at, revocation_version, revoked_at) VALUES (?, ?, zeroblob(32), ?, ?, ?, ?, ?)',
                [
                  credentialId,
                  principalId,
                  '[]',
                  shape.credentialEnds,
                  iso(asked - hour),
                  shape.credentialVersion,
                  shape.credentialRevoked ? iso(asked) : null,
                ],
              );
              const link = insertCredentialAssociation(context, {
                access: harness.access,
                principalId: enrolledHuman,
                credentialKind: 'agent-credential',
                credentialRef: credentialId,
                associationAccess: shape.linkLimited ? 'limited' : 'unrestricted',
                scopes: shape.linkLimited ? ['audit:read'] : null,
                expiresAt: shape.linkLimited ? (shape.linkEnds ?? iso(askEnds)) : shape.linkEnds,
                createdAt: iso(asked - hour),
                decisionOperationId: 'identity.owner.association.offer.create',
                decisionInputDigest: 'b'.repeat(64),
              });
              const ask = requestOwnerConfirmation(context, {
                access: harness.access,
                appendAudit: () => undefined,
                ownerId: String(enrolledHuman),
                associationId: link.id,
                credentialId,
                credentialRevocationVersion: 1,
                agentId: principalId,
                operationId: 'authority.card-approval-cap.set',
                inputJson: canonicalJsonStringify({ run }),
                inputDigest: String(run).padStart(64, '0'),
                judgedFactJson: canonicalJsonStringify({ kind: 'unreadable' }),
                now: { milliseconds: asked, recordedAt: iso(asked) },
              });
              if (shape.settled) {
                harness.access.execute(
                  context,
                  "UPDATE stendar_identity_owner_confirmations SET state = 'declined', resolved_at = ? WHERE id = ?",
                  [iso(asked + 1), ask.id],
                );
              }
              if (shape.linkRevoked) {
                revokeCredentialAssociation(context, {
                  access: harness.access,
                  association: link,
                  revokedAt: iso(asked + 1),
                });
              }
              return ask.id;
            });
            const { standing, listed } = await harness.write((context) => {
              const confirmation = readOwnerConfirmation(context, {
                access: harness.access,
                confirmationId,
              });
              if (confirmation === null) throw new Error('the ask was not stored');
              return {
                standing: askStandingAt(context, {
                  access: harness.access,
                  confirmation,
                  nowMilliseconds: shape.now,
                }),
                listed: listStandingOwnerConfirmations(context, {
                  access: harness.access,
                  ownerId: String(enrolledHuman),
                  nowMilliseconds: shape.now,
                  after: null,
                  limit: 100_000,
                }).some((ask) => ask.id === confirmationId),
              };
            });
            expect(listed).toBe(standing === 'pending');
          },
        ),
        { numRuns: 300 },
      );
    });
  });
});
