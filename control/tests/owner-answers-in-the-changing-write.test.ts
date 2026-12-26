import { afterEach, describe, expect, it } from 'vitest';
import { Cause, Effect, Exit } from 'effect';
import {
  canonicalJsonSha256,
  canonicalJsonStringify,
  ownerAnswerRefused,
  ownerConfirmationNeeded,
  parseDecimal,
  storedRecordUnreadable,
  type OperationGrantEvidence,
} from '@stendar/control/contracts';
import {
  HumanSessionPrincipalContextSchema,
  NonHumanCredentialPrincipalContextSchema,
} from '@stendar/control/contracts/domain-envelopes';
import {
  CARD_APPROVAL_CAP_PERSISTENCE_DEFINITIONS,
  CARD_APPROVAL_CAP_SETTER_ASSOCIATION_PERSISTENCE_DEFINITIONS,
} from '@stendar/control/authority/approval-settings/assembly';
import {
  makeFinancialAuthorityPrograms,
  makeRestartHoldPrograms,
} from '@stendar/control/coordination/owner-programs';
import type { FinancialCoordinationAccess } from '@stendar/control/coordination/financial-support';
import { humanId } from '@stendar/control/identity';
import { ASSOCIATION_OFFER_PERSISTENCE_DEFINITIONS } from '@stendar/control/identity/owner/association-offers';
import {
  OWNER_CONFIRMATION_JUDGED_FACT_DEFINITIONS,
  OWNER_CONFIRMATION_PERSISTENCE_DEFINITIONS,
  listStandingOwnerConfirmations,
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
const capScope = 'approvals:set-card-cap';
const operationId = 'authority.card-approval-cap.set';
const clearScope = 'actions:clear-restart-hold';
const clearOperationId = 'action.restart-hold.clear';

const owner = HumanSessionPrincipalContextSchema.parse({
  kind: 'human-session',
  humanId: String(enrolledHuman),
  authenticator: { methodClass: 'secret-knowledge', strength: 'single-factor' },
  runtimeInstanceId: 'runtime-answers',
  sessionId: 'session-answers',
  authenticatedAt: iso(financialStart - minute),
  authorityEpoch: 1,
  workspaceId: 'default',
  scopes: [],
});

const linked = NonHumanCredentialPrincipalContextSchema.parse({
  kind: 'non-human-credential',
  principalId: 'principal-cred-asking',
  principalKind: 'agent',
  credentialId: 'cred-asking',
  expiresAt: iso(financialStart + 60 * day),
  revocationVersion: 1,
  workspaceId: 'default',
  scopes: [capScope, clearScope],
});

type Cap = { readonly kind: 'bounded'; readonly amount: string } | { readonly kind: 'unbounded' };

const storageFailure = () =>
  Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR', errcode: 5 });

interface Failing {
  match: RegExp | null;
  remaining: number;
}

const failingAccess = (
  access: FinancialCoordinationAccess,
  failing: Failing,
): FinancialCoordinationAccess => {
  const hit = (sql: string) => {
    if (failing.match === null || !failing.match.test(sql)) return;
    failing.remaining -= 1;
    if (failing.remaining === 0) {
      failing.match = null;
      throw storageFailure();
    }
  };
  return {
    queryRows: (context, sql, parameters) => {
      hit(sql);
      return access.queryRows(context, sql, parameters);
    },
    execute: (context, sql, parameters) => {
      hit(sql);
      return access.execute(context, sql, parameters);
    },
  };
};

const withAnswers = (
  run: (setting: {
    readonly harness: FinancialHarness;
    readonly failing: Failing;
    readonly programs: ReturnType<typeof makeFinancialAuthorityPrograms>;
    readonly associationId: string;
  }) => Promise<void>,
  before?: {
    readonly judgedFacts: (harness: FinancialHarness, associationId: string) => Promise<void>;
  },
) =>
  withFinancialDatabase(async (harness) => {
    const columns = await harness.query(
      "SELECT name FROM pragma_table_info('stendar_authority_card_approval_cap')",
    );
    await harness.write((context) => {
      for (const definition of [
        ...CARD_APPROVAL_CAP_PERSISTENCE_DEFINITIONS,
        ...(columns.some((column) => column.name === 'set_through_association_id')
          ? []
          : CARD_APPROVAL_CAP_SETTER_ASSOCIATION_PERSISTENCE_DEFINITIONS),
        ...CREDENTIAL_ASSOCIATION_PERSISTENCE_DEFINITIONS,
        ...ASSOCIATION_OFFER_PERSISTENCE_DEFINITIONS,
        ...OWNER_CONFIRMATION_PERSISTENCE_DEFINITIONS,
      ]) {
        harness.access.execute(context, definition.createStatement);
      }
      harness.access.execute(
        context,
        "INSERT INTO stendar_identity_non_human_principals (id, kind, display_name, deciding_human_id, decision_reference, created_at, revocation_version, workspace_id) VALUES ('principal-cred-asking', 'agent', 'Agent', ?, 'decision-seeded', ?, 1, 'default')",
        [enrolledHuman, iso(financialStart)],
      );
      harness.access.execute(
        context,
        "INSERT INTO stendar_identity_credentials (id, principal_id, verifier, scopes_json, expires_at, issued_at, revocation_version, revoked_at) VALUES ('cred-asking', 'principal-cred-asking', zeroblob(32), ?, ?, ?, 1, NULL)",
        [
          JSON.stringify([capScope, clearScope]),
          iso(financialStart + 60 * day),
          iso(financialStart - day),
        ],
      );
    });
    const association = await harness.write((context) =>
      insertCredentialAssociation(context, {
        access: harness.access,
        principalId: enrolledHuman,
        credentialKind: 'agent-credential',
        credentialRef: 'cred-asking',
        associationAccess: 'unrestricted',
        scopes: null,
        expiresAt: iso(financialStart + 30 * day),
        createdAt: iso(financialStart),
        decisionOperationId: 'identity.owner.association.offer.create',
        decisionInputDigest: 'b'.repeat(64),
      }),
    );
    const terms = {
      revision: 2,
      ownerDecisions: [
        { operationId, ownerConfirms: 'when-it-widens' },
        { operationId: clearOperationId, ownerConfirms: 'always' },
      ],
    };
    await harness.write((context) => {
      harness.access.execute(
        context,
        "INSERT INTO stendar_identity_owner_association_offers (id, principal_id, credential_kind, credential_ref, access, expires_at, terms_json, terms_digest, confirmation, owner_authority_epoch, created_at, offer_expires_at, decision_operation_id, decision_input_digest, state, resolved_at, association_id) VALUES (?, ?, 'agent-credential', 'cred-asking', 'unrestricted', NULL, ?, ?, 'same-computer', 1, ?, ?, 'identity.owner.association.offer.create', ?, 'pending', NULL, NULL)",
        [
          `cao_${association.id.slice(4)}`,
          enrolledHuman,
          canonicalJsonStringify(terms),
          canonicalJsonSha256(terms),
          iso(financialStart - minute),
          iso(financialStart + 9 * minute),
          'b'.repeat(64),
        ],
      );
      harness.access.execute(
        context,
        "UPDATE stendar_identity_owner_association_offers SET state = 'accepted', resolved_at = ?, association_id = ? WHERE id = ?",
        [iso(financialStart), association.id, `cao_${association.id.slice(4)}`],
      );
    });
    await before?.judgedFacts(harness, association.id);
    await harness.write((context) => {
      for (const definition of OWNER_CONFIRMATION_JUDGED_FACT_DEFINITIONS) {
        harness.access.execute(context, definition.createStatement);
      }
    });
    const failing: Failing = { match: null, remaining: 0 };
    const programs = makeFinancialAuthorityPrograms({
      resource: harness.resource,
      access: failingAccess(harness.access, failing),
      clock: harness.clock,
    });
    await run({ harness, failing, programs, associationId: association.id });
  });

const capInput = (cap: Cap, expectedVersion: number) => ({ cap, expectedVersion });

const grantFor = (
  principal: typeof owner | typeof linked,
  input: unknown,
  extra: Partial<OperationGrantEvidence> = {},
): OperationGrantEvidence => ({
  principal,
  operationId,
  inputDigest: canonicalJsonSha256(input),
  ...(principal.kind === 'non-human-credential'
    ? {
        throughAssociation: {
          requiredScopes: [capScope],
          ownerConfirms: false,
          listedAs: 'when-it-widens' as const,
        },
      }
    : {}),
  ...extra,
});

type Answer = { readonly _tag: 'Right' } | { readonly _tag: 'Left'; readonly left: unknown };

const setCap = async (
  programs: ReturnType<typeof makeFinancialAuthorityPrograms>,
  grant: OperationGrantEvidence,
  input: { readonly cap: Cap; readonly expectedVersion: number },
): Promise<Answer> => {
  const exit = await Effect.runPromiseExit(
    programs.setCardApprovalCap({
      humanId: humanId(String(enrolledHuman)),
      cap:
        input.cap.kind === 'bounded'
          ? { kind: 'bounded', amount: parseDecimal(input.cap.amount) }
          : input.cap,
      expectedVersion: input.expectedVersion,
      grant,
    }),
  );
  return Exit.isSuccess(exit)
    ? { _tag: 'Right' }
    : { _tag: 'Left', left: Cause.squash(exit.cause) };
};

const storedCap = async (harness: FinancialHarness) =>
  harness.query(
    'SELECT cap_kind, amount, version FROM stendar_authority_card_approval_cap WHERE singleton = 1',
  );

const askFor = (
  harness: FinancialHarness,
  associationId: string,
  input: unknown,
  judgedFactJson: string,
  askedOperationId: string = operationId,
) =>
  harness.write((context) =>
    requestOwnerConfirmation(context, {
      access: harness.access,
      appendAudit: () => undefined,
      ownerId: String(enrolledHuman),
      associationId,
      credentialId: 'cred-asking',
      credentialRevocationVersion: 1,
      agentId: 'principal-cred-asking',
      operationId: askedOperationId,
      inputJson: canonicalJsonStringify(input),
      inputDigest: canonicalJsonSha256(input),
      judgedFactJson,
      now: { milliseconds: financialStart, recordedAt: iso(financialStart) },
    }),
  );

const recordAskWithoutJudgedState = (
  harness: FinancialHarness,
  associationId: string,
  confirmationId: string,
  input: unknown,
) =>
  harness.write((context) => {
    harness.access.execute(
      context,
      "INSERT INTO stendar_identity_owner_confirmations (id, owner_id, association_id, credential_id, credential_revocation_version, agent_id, operation_id, input_json, input_digest, created_at, expires_at, state, resolved_at) VALUES (?, ?, ?, 'cred-asking', 1, 'principal-cred-asking', ?, ?, ?, ?, ?, 'pending', NULL)",
      [
        confirmationId,
        String(enrolledHuman),
        associationId,
        operationId,
        canonicalJsonStringify(input),
        canonicalJsonSha256(input),
        iso(financialStart - minute),
        iso(financialStart + 9 * minute),
      ],
    );
  });

const askState = async (harness: FinancialHarness, confirmationId: string) =>
  harness.write(
    (context) =>
      readOwnerConfirmation(context, { access: harness.access, confirmationId })?.state ?? null,
  );

const startAt100 = async (programs: ReturnType<typeof makeFinancialAuthorityPrograms>) => {
  const input = capInput({ kind: 'bounded', amount: '100' }, 0);
  const set = await setCap(programs, grantFor(owner, input), input);
  expect(set._tag).toBe('Right');
};

const judgedAt100 = canonicalJsonStringify({
  kind: 'read',
  value: { kind: 'set', cap: { kind: 'bounded', amount: '100' }, version: 1 },
});

describe("the owner's answer to an ask, checked and settled in the write that makes the change", () => {
  it('records the fact a widening was judged on in the ask the linked credential gets', async () => {
    await withAnswers(async ({ harness, programs }) => {
      await startAt100(programs);
      const input = capInput({ kind: 'bounded', amount: '200' }, 1);
      const answered = await setCap(programs, grantFor(linked, input), input);
      expect(answered._tag).toBe('Left');
      const needed = answered._tag === 'Left' ? ownerConfirmationNeeded(answered.left) : undefined;
      expect(needed?.reason).toBe('widens');
      expect(needed?.judgedFactJson).toBe(judgedAt100);
      expect(await storedCap(harness)).toEqual([
        { cap_kind: 'bounded', amount: '100', version: 1 },
      ]);
    });
  });

  it.each([
    ['reading the ask', /FROM stendar_identity_owner_confirmations WHERE id/u, 1],
    ['reading the fact the ask was judged on', /FROM stendar_authority_card_approval_cap/u, 1],
    ['making the change', /stendar_authority_card_approval_cap/u, 3],
    ['closing the ask', /UPDATE stendar_identity_owner_confirmations/u, 1],
    ['recording the closed ask', /INSERT INTO stendar_audit/u, 2],
  ] as const)(
    'changes nothing and leaves the ask waiting when storage fails while %s, and the same answer then succeeds',
    async (_step, match, nth) => {
      await withAnswers(async ({ harness, failing, programs, associationId }) => {
        await startAt100(programs);
        const input = capInput({ kind: 'bounded', amount: '200' }, 1);
        const ask = await askFor(harness, associationId, input, judgedAt100);
        const answering = grantFor(owner, input, { answering: { confirmationId: ask.id } });
        failing.match = match;
        failing.remaining = nth;
        const failed = await setCap(programs, answering, input);
        expect(failing.match, 'the step was reached').toBeNull();
        expect(failed._tag).toBe('Left');
        if (failed._tag === 'Left') {
          expect(ownerAnswerRefused(failed.left)).toBeUndefined();
          expect(ownerConfirmationNeeded(failed.left)).toBeUndefined();
        }
        expect(await askState(harness, ask.id)).toBe('pending');
        expect(await storedCap(harness)).toEqual([
          { cap_kind: 'bounded', amount: '100', version: 1 },
        ]);
        expect((await setCap(programs, answering, input))._tag).toBe('Right');
        expect(await askState(harness, ask.id)).toBe('confirmed');
        expect(await storedCap(harness)).toEqual([
          { cap_kind: 'bounded', amount: '200', version: 2 },
        ]);
      });
    },
  );

  it('closes the ask as changed, and changes nothing, when the fact moved while it waited; a second answer finds it closed', async () => {
    await withAnswers(async ({ harness, programs, associationId }) => {
      await startAt100(programs);
      const input = capInput({ kind: 'bounded', amount: '200' }, 1);
      const ask = await askFor(harness, associationId, input, judgedAt100);
      const moved = capInput({ kind: 'bounded', amount: '150' }, 1);
      expect((await setCap(programs, grantFor(owner, moved), moved))._tag).toBe('Right');
      const answering = grantFor(owner, input, { answering: { confirmationId: ask.id } });
      const refused = await setCap(programs, answering, input);
      expect(refused._tag === 'Left' ? ownerAnswerRefused(refused.left)?.reason : null).toBe(
        'state-changed',
      );
      expect(await askState(harness, ask.id)).toBe('outdated');
      expect(await storedCap(harness)).toEqual([
        { cap_kind: 'bounded', amount: '150', version: 2 },
      ]);
      const again = await setCap(programs, answering, input);
      expect(again._tag === 'Left' ? ownerAnswerRefused(again.left)?.reason : null).toBe(
        'not-pending',
      );
    });
  });

  it('reads an ask recorded before asks kept the state they were judged on as outdated: no list shows it, it never runs, and an answer closes it as outdated', async () => {
    const input = capInput({ kind: 'bounded', amount: '200' }, 1);
    const earlier = `oco_${'1'.repeat(32)}`;
    await withAnswers(
      async ({ harness, programs }) => {
        await startAt100(programs);
        expect(
          await harness.write((context) =>
            readOwnerConfirmation(context, { access: harness.access, confirmationId: earlier }),
          ),
        ).toMatchObject({ state: 'outdated', judgedFactJson: null });
        expect(
          await harness.write((context) =>
            listStandingOwnerConfirmations(context, {
              access: harness.access,
              ownerId: String(enrolledHuman),
              nowMilliseconds: financialStart,
              after: null,
              limit: 10,
            }),
          ),
        ).toEqual([]);

        const answering = grantFor(owner, input, { answering: { confirmationId: earlier } });
        const refused = await setCap(programs, answering, input);
        expect(refused._tag === 'Left' ? ownerAnswerRefused(refused.left)?.reason : null).toBe(
          'state-changed',
        );
        expect(await storedCap(harness)).toEqual([
          { cap_kind: 'bounded', amount: '100', version: 1 },
        ]);
        expect(
          await harness.query(
            'SELECT state, ended_because FROM stendar_identity_owner_confirmations WHERE id = ?',
            [earlier],
          ),
        ).toEqual([{ state: 'withdrawn', ended_because: 'state-changed' }]);
      },
      {
        judgedFacts: async (harness, associationId) => {
          await recordAskWithoutJudgedState(harness, associationId, earlier, input);
        },
      },
    );
  });

  it('closes an ask recorded before asks kept their judged state when the same request is asked again, and makes a new ask', async () => {
    const input = capInput({ kind: 'bounded', amount: '200' }, 1);
    const earlier = `oco_${'2'.repeat(32)}`;
    await withAnswers(
      async ({ harness, associationId }) => {
        const again = await askFor(harness, associationId, input, judgedAt100);
        expect(again).toMatchObject({ state: 'pending', judgedFactJson: judgedAt100 });
        expect(again.id).not.toBe(earlier);
        expect(await askState(harness, earlier)).toBe('outdated');
      },
      {
        judgedFacts: async (harness, associationId) => {
          await recordAskWithoutJudgedState(harness, associationId, earlier, input);
        },
      },
    );
  });

  it('lets only one of two answers given at the same moment make the change', async () => {
    await withAnswers(async ({ harness, programs, associationId }) => {
      await startAt100(programs);
      const input = capInput({ kind: 'bounded', amount: '200' }, 1);
      const ask = await askFor(harness, associationId, input, judgedAt100);
      const answering = grantFor(owner, input, { answering: { confirmationId: ask.id } });
      const answers = await Promise.all([
        setCap(programs, answering, input),
        setCap(programs, answering, input),
      ]);
      expect(answers.filter((answer) => answer._tag === 'Right')).toHaveLength(1);
      const refused = answers.find((answer) => answer._tag === 'Left');
      expect(refused?._tag === 'Left' ? ownerAnswerRefused(refused.left)?.reason : null).toBe(
        'not-pending',
      );
      expect(await storedCap(harness)).toEqual([
        { cap_kind: 'bounded', amount: '200', version: 2 },
      ]);
    });
  });

  it("fails with a named cause and makes no ask when the restart hold that clearing reads can't be read, for the owner too, and asks once it can be read again", async () => {
    await withAnswers(async ({ harness }) => {
      const hold = makeRestartHoldPrograms({
        resource: harness.resource,
        access: harness.access,
        clock: harness.clock,
      });
      const holdNow = await Effect.runPromiseExit(
        hold.set({ humanId: String(enrolledHuman), expectedVersion: 0, held: true }),
      );
      expect(Exit.isSuccess(holdNow)).toBe(true);
      await harness.execute('PRAGMA ignore_check_constraints = ON');
      await harness.execute('UPDATE stendar_actions_restart_hold SET held = 7 WHERE singleton = 1');
      await harness.execute('PRAGMA ignore_check_constraints = OFF');
      const input = { held: false, expectedVersion: 1 };
      const clearAs = (grant: OperationGrantEvidence) =>
        Effect.runPromiseExit(
          hold.set({ humanId: String(enrolledHuman), expectedVersion: 1, held: false, grant }),
        );
      const asLinked: OperationGrantEvidence = {
        principal: linked,
        operationId: clearOperationId,
        inputDigest: canonicalJsonSha256(input),
        throughAssociation: {
          requiredScopes: [clearScope],
          ownerConfirms: false,
          listedAs: 'always',
        },
      };
      const asOwner: OperationGrantEvidence = {
        principal: owner,
        operationId: clearOperationId,
        inputDigest: canonicalJsonSha256(input),
      };
      for (const grant of [asLinked, asOwner]) {
        const cleared = await clearAs(grant);
        const thrown = Exit.isFailure(cleared) ? Cause.squash(cleared.cause) : undefined;
        expect(storedRecordUnreadable(thrown)?.message).toBe(
          "a stored record this change has to read can't be read, so nothing changed and no ask was made",
        );
        expect(ownerConfirmationNeeded(thrown)).toBeUndefined();
      }
      expect(
        await harness.query('SELECT count(*) AS asks FROM stendar_identity_owner_confirmations'),
      ).toEqual([{ asks: 0 }]);
      expect(
        await harness.query(
          'SELECT held, version FROM stendar_actions_restart_hold WHERE singleton = 1',
        ),
      ).toEqual([{ held: 7, version: 1 }]);

      await harness.execute('UPDATE stendar_actions_restart_hold SET held = 1 WHERE singleton = 1');
      const repaired = await clearAs(asLinked);
      const asked = ownerConfirmationNeeded(
        Exit.isFailure(repaired) ? Cause.squash(repaired.cause) : undefined,
      );
      expect(JSON.parse(asked?.judgedFactJson ?? 'null')).toMatchObject({
        kind: 'read',
        value: { held: true },
      });
      expect(
        await harness.query(
          'SELECT held, version FROM stendar_actions_restart_hold WHERE singleton = 1',
        ),
      ).toEqual([{ held: 1, version: 1 }]);
    });
  });

  it("keeps a locked database a failure for a linked credential's decision: no ask, no change", async () => {
    await withAnswers(async ({ harness, failing, programs }) => {
      await startAt100(programs);
      const input = capInput({ kind: 'bounded', amount: '200' }, 1);
      failing.match = /FROM stendar_authority_card_approval_cap/u;
      failing.remaining = 1;
      const failed = await setCap(programs, grantFor(linked, input), input);
      expect(failed._tag).toBe('Left');
      if (failed._tag === 'Left') expect(ownerConfirmationNeeded(failed.left)).toBeUndefined();
      expect(await storedCap(harness)).toEqual([
        { cap_kind: 'bounded', amount: '100', version: 1 },
      ]);
    });
  });
});
