import { Buffer } from 'node:buffer';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import {
  appendAuditRecord,
  makeAuditPersistence,
  makeAuditService,
} from '@stendar/control/audit/assembly';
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
import { ASSOCIATION_OFFER_PERSISTENCE_DEFINITIONS } from '@stendar/control/identity/owner/association-offers';
import { CREDENTIAL_ASSOCIATION_PERSISTENCE_DEFINITIONS } from '@stendar/control/identity/owner/credential-associations';
import { makeAuditReadOperation } from '@stendar/control/audit/operations';
import { makeOwnerCredentialAssociations } from '@stendar/control/coordination/owner-credential-associations';
import {
  createOwnerAssociationOperations,
  ownerAssociationsListContract,
} from '@stendar/control/identity/owner/operations';
import type { TransactionContext } from '@stendar/control/resources';
import {
  enrolledHuman,
  financialStart,
  markTrustedTimeBehind,
  recordTrustedCheckpoint,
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

const listPage = (harness: FinancialHarness) => {
  const unused = () => Promise.reject(new Error('not used by the list'));
  const operations = createOwnerAssociationOperations({
    create: unused,
    restrict: unused,
    revoke: unused,
    previewOffer: unused,
    createOffer: unused,
    readOffer: unused,
    listOffers: unused,
    withdrawOffer: unused,
    inspectOffer: unused,
    acceptOffer: unused,
    list: (input) =>
      harness.write((context) => ({
        kind: 'listed' as const,
        entries: listOwnerCredentialAssociations(context, {
          ...input,
          access: harness.access,
          now,
          ownerViewOperations: ownerView,
        }),
      })),
    listConfirmations: unused,
    settleConfirmation: unused,
    invokeAsOwner: unused,
    now: () => financialStart,
  });
  const list = operations.find(
    (operation) => operation.contract.operationId === ownerAssociationsListContract.operationId,
  );
  if (list === undefined) throw new Error('expected the list operation');
  return async (
    input: { readonly associationId?: string; readonly cursor?: string },
    principal = ownerSession(),
  ) => {
    const handler = list.handler as (
      input: unknown,
      context: unknown,
      grant: unknown,
    ) => Promise<unknown>;
    const answer = await handler(
      input,
      principal,
      grantFor(ownerAssociationsListContract.operationId, principal),
    );
    return {
      answer: ownerAssociationsListContract.output.parse(answer),
      bytes: Buffer.byteLength(JSON.stringify(answer)),
    };
  };
};

const listedIds = (answer: unknown): string[] => {
  const parsed = ownerAssociationsListContract.output.parse(answer);
  return parsed.kind === 'listed'
    ? parsed.associations.map((association) => association.associationId)
    : [];
};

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

  it("answers an agent with no association in its own view while trusted time is uncertain, writing nothing, and refuses an associated agent's owner view until trusted time returns", async () => {
    await withAssociations(async (harness) => {
      await seedCredential(harness, 'cred-agent', { scopes: ['audit:read'] });
      await seedCredential(harness, 'cred-unassociated', { scopes: ['audit:read'] });
      const created = await create(harness, { credentialId: 'cred-agent', scopes: ['audit:read'] });
      if (created.kind !== 'created') throw new Error('expected an association');
      const representation = makeOwnerCredentialAssociations({
        resource: harness.resource,
        access: harness.access,
        clock: harness.clock,
        linkInventory: () => ({
          ownerViewOperations: ownerView,
          ownerReadOperations: [],
          ownerDecisionOperations: [],
        }),
      }).representation;
      const read = (credentialId: string) =>
        representation({
          principal: agentPrincipal(credentialId, ['audit:read']),
          operationId: 'audit.read',
          requiredScopes: ['audit:read'],
        });
      const audited = async () =>
        (await harness.query('SELECT COUNT(*) AS count FROM stendar_audit_records'))[0]?.count;

      await markTrustedTimeBehind(harness);
      const before = await audited();
      await expect(read('cred-unassociated')).resolves.toBeNull();
      await expect(read('cred-agent')).rejects.toMatchObject({
        name: 'CredentialAssociationClockUncertain',
      });
      expect(await audited()).toBe(before);

      await recordTrustedCheckpoint(harness);
      await expect(read('cred-agent')).resolves.toMatchObject({
        associationId: created.association.associationId,
      });
      await expect(read('cred-unassociated')).resolves.toBeNull();
    });
  });

  it('needs trusted time to answer an agent in its own view after its association expires, until the owner revokes the association', async () => {
    await withAssociations(async (harness) => {
      await seedCredential(harness, 'cred-agent', { scopes: ['audit:read'] });
      const created = await create(harness, {
        credentialId: 'cred-agent',
        scopes: ['audit:read'],
        expiresAt: financialStart + minute,
      });
      if (created.kind !== 'created') throw new Error('expected an association');
      const associations = makeOwnerCredentialAssociations({
        resource: harness.resource,
        access: harness.access,
        clock: harness.clock,
        linkInventory: () => ({
          ownerViewOperations: ownerView,
          ownerReadOperations: [],
          ownerDecisionOperations: [],
        }),
      });
      const read = () =>
        associations.representation({
          principal: agentPrincipal('cred-agent', ['audit:read']),
          operationId: 'audit.read',
          requiredScopes: ['audit:read'],
        });

      const expired = financialStart + 5 * minute;
      harness.readings.wallClockMilliseconds = expired;
      harness.readings.monotonicMilliseconds += 5 * minute;
      await recordTrustedCheckpoint(harness);
      await expect(read()).resolves.toBeNull();

      await markTrustedTimeBehind(harness);
      await expect(read()).rejects.toMatchObject({ name: 'CredentialAssociationClockUncertain' });

      harness.readings.wallClockMilliseconds = expired;
      await recordTrustedCheckpoint(harness);
      expect(
        await Effect.runPromise(
          associations.revoke({
            grant: grantFor('identity.owner.association.revoke'),
            associationId: created.association.associationId,
            expectedVersion: 1,
          }),
        ),
      ).toMatchObject({ kind: 'revoked' });
      await markTrustedTimeBehind(harness);
      await expect(read()).resolves.toBeNull();
    });
  });

  it("lets an associated credential page the owner's view of the audit log one record at a time to its end, without its own reads pushing the end away, while each read stays in the owner's view", async () => {
    await withAssociations(async (harness) => {
      await seedCredential(harness, 'cred-agent', { scopes: ['audit:read'] });
      const created = await create(harness, { credentialId: 'cred-agent', scopes: ['audit:read'] });
      if (created.kind !== 'created') throw new Error('expected an association');
      const representation = makeOwnerCredentialAssociations({
        resource: harness.resource,
        access: harness.access,
        clock: harness.clock,
        linkInventory: () => ({
          ownerViewOperations: ownerView,
          ownerReadOperations: [],
          ownerDecisionOperations: [],
        }),
      }).representation;
      const service = makeAuditService({
        resource: harness.resource,
        persistence: makeAuditPersistence({ resource: harness.resource, access: harness.access }),
      });
      const auditRead = makeAuditReadOperation({
        cursorKey: new Uint8Array(32).fill(9),
        now: () => financialStart,
        service,
      });
      const handler = auditRead.handler as (input: unknown, context: unknown) => Promise<unknown>;
      const agent = agentPrincipal('cred-agent', ['audit:read']);
      const readPage = async (cursor: string | undefined) => {
        const representing = await representation({
          principal: agent,
          operationId: 'audit.read',
          requiredScopes: ['audit:read'],
        });
        if (representing === null) throw new Error('expected the owner view');
        const page = (await handler(
          { limit: 1, ...(cursor === undefined ? {} : { cursor }) },
          { ...agent, representing },
        )) as {
          readonly records: readonly { readonly actorId: string | null }[];
          readonly nextCursor: string | null;
        };
        return page;
      };
      const before = await harness.query('SELECT COUNT(*) AS count FROM stendar_audit_records');
      const recordsBefore = Number(before[0]?.count);
      const seen: (string | null)[] = [];
      let cursor: string | undefined;
      let pages = 0;
      do {
        const page = await readPage(cursor);
        seen.push(...page.records.map((record) => record.actorId));
        cursor = page.nextCursor ?? undefined;
        pages += 1;
      } while (cursor !== undefined && pages <= recordsBefore + 5);

      expect(cursor).toBeUndefined();
      expect(pages).toBeLessThanOrEqual(recordsBefore + 1);
      expect(seen).not.toContain(created.association.associationId);
      expect(
        (await associationAudits(harness)).filter(
          (row) => row.event_type === 'identity.owner.association.used',
        ),
      ).toHaveLength(pages);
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
      for (const unchanged of [
        { scopes: ['audit:read', 'action:read', 'audit:read'] },
        { expiresAt: iso(financialStart + day) },
        { scopes: ['action:read', 'audit:read'], expiresAt: iso(financialStart + day) },
      ]) {
        expect(await restrict(unchanged, 1)).toEqual({ kind: 'refused', reason: 'not-narrower' });
      }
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
          limit: 10,
        }),
      );
      expect(listed.map(({ view }) => [view.state, view.version])).toEqual([['revoked', 3]]);
      expect((await associationAudits(harness)).map((row) => row.event_type)).toEqual([
        'identity.owner.association.created',
        'identity.owner.association.restricted',
        'identity.owner.association.revoked',
      ]);
    });
  });

  it('lists associations a page at a time, oldest first, under the response size bound, finds one by its ID without the rest, and refuses a cursor that is altered or belongs to another member', async () => {
    await withAssociations(async (harness) => {
      const created: string[] = [];
      for (let index = 0; index < 70; index += 1) {
        const credentialId = `cred-agent-${String(index).padStart(2, '0')}`;
        await seedCredential(harness, credentialId);
        const association = await create(harness, { credentialId, scopes: ['audit:read'] });
        if (association.kind !== 'created') throw new Error('expected an association');
        created.push(association.association.associationId);
      }
      const list = listPage(harness);

      const first = await list({});
      if (first.answer.kind !== 'listed' || first.answer.nextCursor === null) {
        throw new Error(`expected a first page with more, got ${JSON.stringify(first.answer)}`);
      }
      created.sort();
      expect(listedIds(first.answer)).toEqual(created.slice(0, 64));
      const second = await list({ cursor: first.answer.nextCursor });
      expect(second.answer).toMatchObject({ kind: 'listed', nextCursor: null });
      expect(listedIds(second.answer)).toEqual(created.slice(64));

      const one = await list({ associationId: created[42] ?? '' });
      expect(one.answer).toMatchObject({ kind: 'listed', nextCursor: null });
      expect(listedIds(one.answer)).toEqual([created[42]]);

      const altered = `${first.answer.nextCursor.slice(0, -1)}${first.answer.nextCursor.endsWith('0') ? '1' : '0'}`;
      expect((await list({ cursor: altered })).answer).toEqual({
        kind: 'rejected',
        reason: 'invalid-cursor',
      });
      const other = HumanSessionPrincipalContextSchema.parse({
        ...ownerSession(),
        humanId: 'hum_other_member',
      });
      expect((await list({ cursor: first.answer.nextCursor }, other)).answer).toEqual({
        kind: 'rejected',
        reason: 'invalid-cursor',
      });
    });
  });

  it("reads each page of the owner's associations through an index in list order, without sorting the table", async () => {
    await withAssociations(async (harness) => {
      for (let index = 0; index < 3; index += 1) {
        const credentialId = `cred-agent-${String(index)}`;
        await seedCredential(harness, credentialId);
        await create(harness, { credentialId, scopes: ['audit:read'] });
      }
      const reads: { readonly sql: string; readonly parameters: readonly unknown[] }[] = [];
      const recording = {
        ...harness.access,
        queryRows: (
          context: TransactionContext,
          sql: string,
          parameters: readonly unknown[] = [],
        ) => {
          if (sql.includes('FROM stendar_identity_credential_associations ')) {
            reads.push({ sql, parameters });
          }
          return harness.access.queryRows(context, sql, parameters);
        },
      };
      const page = (after?: { readonly createdAt: string; readonly id: string }) =>
        harness.write((context) =>
          listOwnerCredentialAssociations(context, {
            access: recording,
            grant: grantFor('identity.owner.associations.list'),
            now,
            ownerViewOperations: ownerView,
            ...(after === undefined ? {} : { after }),
            limit: 2,
          }),
        );
      const first = await page();
      await page(first.at(-1)?.position);
      expect(reads.map(({ sql }) => sql.includes('created_at >'))).toEqual([false, true]);
      for (const { sql, parameters } of reads) {
        const plan = (await harness.query(`EXPLAIN QUERY PLAN ${sql}`, parameters)).map((row) =>
          String(row.detail),
        );
        expect(plan.join('\n'), sql).toContain(
          'USING INDEX stendar_identity_credential_associations_principal_order',
        );
        expect(plan.join('\n'), sql).not.toContain('TEMP B-TREE');
      }
    });
  });

  it('keeps a page of associations with the most and longest scopes within the response size bound, and reaches every one by following the cursor', async () => {
    await withAssociations(async (harness) => {
      const scopes = Array.from(
        { length: 128 },
        (_, index) => `scope${String(index).padStart(3, '0')}:${'x'.repeat(240)}`,
      );
      const created: string[] = [];
      for (let index = 0; index < 6; index += 1) {
        const credentialId = `cred-wide-${String(index)}`;
        await seedCredential(harness, credentialId, { scopes });
        const association = await create(harness, { credentialId, scopes });
        if (association.kind !== 'created') throw new Error('expected an association');
        created.push(association.association.associationId);
      }
      const list = listPage(harness);
      const seen: string[] = [];
      let cursor: string | null = null;
      let pages = 0;
      do {
        const page = await list(cursor === null ? {} : { cursor });
        if (page.answer.kind !== 'listed') throw new Error('expected a page');
        expect(page.bytes).toBeLessThanOrEqual(
          ownerAssociationsListContract.access.sizeBounds.outputBytes,
        );
        seen.push(...listedIds(page.answer));
        cursor = page.answer.nextCursor;
        pages += 1;
      } while (cursor !== null && pages < 10);
      expect(seen).toEqual(created.sort());
      expect(pages).toBeGreaterThan(1);
    });
  });

  it('keeps the table strictly narrowing to real instants, final on revocation, one live association per credential, and every row kept, whoever writes it', async () => {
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
        `UPDATE stendar_identity_credential_associations SET expires_at = '2026-10-08T24:00:00.000Z', version = 2 WHERE id = '${id}'`,
        `UPDATE stendar_identity_credential_associations SET expires_at = '2026-09-31T00:00:00.000Z', version = 2 WHERE id = '${id}'`,
        `UPDATE stendar_identity_credential_associations SET revoked_at = '2026-02-30T00:00:00.000Z', version = 2 WHERE id = '${id}'`,
        `DELETE FROM stendar_identity_credential_associations WHERE id = '${id}'`,
        `INSERT INTO stendar_identity_credential_associations (id, principal_id, credential_kind, credential_ref, access, scopes_json, expires_at, created_at, decision_operation_id, decision_input_digest, version, updated_at) VALUES ('cra_${'0'.repeat(32)}', '${String(enrolledHuman)}', 'agent-credential', 'cred-agent', 'limited', '["action:read"]', '${iso(financialStart + day)}', '${iso(financialStart)}', 'identity.owner.association.create', '${'b'.repeat(64)}', 1, '${iso(financialStart)}')`,
        `INSERT INTO stendar_identity_credential_associations (id, principal_id, credential_kind, credential_ref, access, scopes_json, expires_at, created_at, decision_operation_id, decision_input_digest, version, updated_at) VALUES ('cra_${'1'.repeat(32)}', '${String(enrolledHuman)}', 'agent-credential', 'cred-missing', 'limited', '["action:read"]', '${iso(financialStart + day)}', '${iso(financialStart)}', 'identity.owner.association.create', '${'b'.repeat(64)}', 1, '${iso(financialStart)}')`,
      ];
      for (const sql of attempts) {
        await expect(harness.execute(sql), sql).rejects.toThrow();
      }
      for (const unchanged of [
        `UPDATE stendar_identity_credential_associations SET version = 2, updated_at = '${iso(financialStart + 1)}' WHERE id = '${id}'`,
        `UPDATE stendar_identity_credential_associations SET scopes_json = '["action:read"]', expires_at = '${iso(financialStart + day)}', version = 2 WHERE id = '${id}'`,
      ]) {
        await expect(harness.execute(unchanged), unchanged).rejects.toMatchObject({
          cause: { message: 'a credential association can only narrow, and a revocation is final' },
        });
      }
      await harness.execute(
        `UPDATE stendar_identity_credential_associations SET expires_at = '${iso(financialStart + day - 1)}', version = 2 WHERE id = '${id}'`,
      );
      await harness.execute(
        `UPDATE stendar_identity_credential_associations SET revoked_at = '${iso(financialStart)}', version = 3 WHERE id = '${id}'`,
      );
      await expect(
        harness.execute(
          `UPDATE stendar_identity_credential_associations SET revoked_at = NULL, version = 4 WHERE id = '${id}'`,
        ),
      ).rejects.toThrow();
      expect(
        await create(harness, { credentialId: 'cred-agent', scopes: ['action:read'] }),
      ).toMatchObject({ kind: 'created' });
    });
  });
});
