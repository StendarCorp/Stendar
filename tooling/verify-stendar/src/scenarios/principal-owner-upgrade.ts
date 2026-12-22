import { randomBytes, randomInt } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { RECOVERY_CODE_ALPHABET } from '@stendar/core/secret-forms';
import { canonicalJsonSha256 } from '@stendar/control/contracts';
import { PROPOSAL_REAL_INSTANT_PERSISTENCE_DEFINITIONS } from '@stendar/control/authority/proposals/assembly';
import { OWNER_PERSISTENCE_DEFINITIONS } from '@stendar/control/identity/owner/assembly';
import { ASSOCIATION_OFFER_PERSISTENCE_DEFINITIONS } from '@stendar/control/identity/owner/association-offers';
import { CREDENTIAL_ASSOCIATION_PERSISTENCE_DEFINITIONS } from '@stendar/control/identity/owner/credential-associations';
import {
  OWNER_CONFIRMATION_JUDGED_FACT_DEFINITIONS,
  OWNER_CONFIRMATION_PERSISTENCE_DEFINITIONS,
} from '@stendar/control/identity/owner/confirmations';
import { RESTART_HOLD_SETTER_ASSOCIATION_PERSISTENCE_DEFINITIONS } from '@stendar/control/actions/assembly';
import {
  AGENT_CARD_APPROVALS_SETTER_ASSOCIATION_PERSISTENCE_DEFINITIONS,
  APPROVAL_SETTINGS_SETTER_ASSOCIATION_PERSISTENCE_DEFINITIONS,
  CARD_APPROVAL_CAP_SETTER_ASSOCIATION_PERSISTENCE_DEFINITIONS,
} from '@stendar/control/authority/approval-settings/assembly';
import { SELF_STOP_SETTER_ASSOCIATION_PERSISTENCE_DEFINITIONS } from '@stendar/control/authority/emergency/assembly';
import { z } from 'zod';

import { delay } from '../bounded-io.js';
import { failed, isUnparsed, unparsed, verdict } from '../scenario-support.js';
import type { InvariantResult, ScenarioContext, ScenarioModule } from '../types.js';
import { parseDescribedOperation } from './credential-revocation.js';

const productDatabaseFile = 'product.sqlite';
const rejectionExitCode = 2;
const doctorNeedsAction = 5;
const loginRetryMilliseconds = 5_000;
const loginDeadlineMilliseconds = 75_000;
const recoveryCodeLength = 20;

const doctorReportSchema = z.object({
  kind: z.literal('doctor'),
  parts: z.array(z.object({ kind: z.string(), cause: z.string(), state: z.string().optional() })),
});
const doctorEnvelopeSchema = z.object({ requestId: z.string(), result: doctorReportSchema });
type DoctorReport = z.infer<typeof doctorReportSchema>;

const holdSchema = z.object({ kind: z.literal('hold'), held: z.boolean() });
const selectedSchema = z.object({ kind: z.literal('owner-selected'), ownerId: z.string() });
const refusedSchema = z.object({ kind: z.literal('owner-select-refused'), reason: z.string() });

interface CommandOutcome {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

const lastJson = (stdout: string): unknown => {
  try {
    return JSON.parse(stdout.trim().split('\n').at(-1) ?? '');
  } catch {
    return unparsed;
  }
};

const resultOf = (stdout: string): unknown => {
  const parsed = lastJson(stdout);
  return typeof parsed === 'object' && parsed !== null && 'result' in parsed
    ? parsed.result
    : parsed;
};

const evidence = (outcome: CommandOutcome): string =>
  JSON.stringify({ status: outcome.status, stdout: outcome.stdout });

const migrationUnitChecksum = (
  unitId: string,
  definition:
    | { readonly createStatement: string; readonly factId: string }
    | { readonly statements: readonly string[]; readonly factId: string },
): string =>
  canonicalJsonSha256({
    id: unitId,
    kind: 'transactional',
    compatibilityClass: 'backward_compatible',
    semantics: 'production-composition-v1',
    definition:
      'createStatement' in definition
        ? { createStatement: definition.createStatement, factId: definition.factId }
        : { factId: definition.factId, statements: definition.statements },
  });

const historyRowSchema = z.object({
  ordinal: z.number().int(),
  migration_id: z.string(),
  definition_checksum: z.string(),
});

const setterAssociationUnits = [
  ...APPROVAL_SETTINGS_SETTER_ASSOCIATION_PERSISTENCE_DEFINITIONS,
  ...CARD_APPROVAL_CAP_SETTER_ASSOCIATION_PERSISTENCE_DEFINITIONS,
  ...AGENT_CARD_APPROVALS_SETTER_ASSOCIATION_PERSISTENCE_DEFINITIONS,
  ...SELF_STOP_SETTER_ASSOCIATION_PERSISTENCE_DEFINITIONS,
  ...RESTART_HOLD_SETTER_ASSOCIATION_PERSISTENCE_DEFINITIONS,
] as const;

const ownerAndLaterUnits = [
  ...OWNER_PERSISTENCE_DEFINITIONS,
  ...CREDENTIAL_ASSOCIATION_PERSISTENCE_DEFINITIONS,
  ...ASSOCIATION_OFFER_PERSISTENCE_DEFINITIONS,
  ...PROPOSAL_REAL_INSTANT_PERSISTENCE_DEFINITIONS,
  ...OWNER_CONFIRMATION_PERSISTENCE_DEFINITIONS,
  ...setterAssociationUnits,
  ...OWNER_CONFIRMATION_JUDGED_FACT_DEFINITIONS,
] as const;

const ownerSchemaObjects = [
  ['TRIGGER', 'stendar_identity_owner_confirmations_judged_fact_kept'],
  ['TRIGGER', 'stendar_identity_owner_confirmations_judged_on_insert'],
  ['INDEX', 'stendar_identity_owner_confirmations_one_waiting'],
  ['INDEX', 'stendar_identity_owner_confirmations_owner_order'],
  ['TRIGGER', 'stendar_identity_owner_confirmations_kept'],
  ['TRIGGER', 'stendar_identity_owner_confirmations_settles_once'],
  ['TRIGGER', 'stendar_identity_owner_confirmations_pending_insert'],
  ['TABLE', 'stendar_identity_owner_confirmations'],
  ...PROPOSAL_REAL_INSTANT_PERSISTENCE_DEFINITIONS.map(
    ({ tableName }) => ['TRIGGER', tableName] as const,
  ),
  ['TRIGGER', 'stendar_identity_owner_association_offers_ends_before_association'],
  ['TRIGGER', 'stendar_identity_owner_association_offers_kept'],
  ['TRIGGER', 'stendar_identity_owner_association_offers_settles_once'],
  ['TRIGGER', 'stendar_identity_owner_association_offers_pending_insert'],
  ['TRIGGER', 'stendar_identity_owner_association_offers_existing_credential'],
  ['INDEX', 'stendar_identity_owner_association_offers_pending_credential'],
  ['TABLE', 'stendar_identity_owner_association_offers'],
  ['TRIGGER', 'stendar_identity_credential_associations_kept'],
  ['TRIGGER', 'stendar_identity_credential_associations_narrow_only'],
  ['TRIGGER', 'stendar_identity_credential_associations_agent_credential'],
  ['INDEX', 'stendar_identity_credential_associations_live_credential'],
  ['TABLE', 'stendar_identity_credential_associations'],
  ['TRIGGER', 'stendar_identity_owner_write_once_update'],
  ['TRIGGER', 'stendar_identity_owner_write_once_delete'],
  ['INDEX', 'stendar_identity_owner_associations_credential'],
  ['TABLE', 'stendar_identity_owner_associations'],
  ['TABLE', 'stendar_identity_owner'],
] as const;

type FixtureEdit = (database: DatabaseSync) => void;

const seedBeforeOwners =
  (...edits: readonly FixtureEdit[]) =>
  ({ stateDirectory }: { readonly stateDirectory: string }): void => {
    const database = new DatabaseSync(join(stateDirectory, productDatabaseFile));
    try {
      database.exec('PRAGMA foreign_keys = ON');
      const history = z
        .array(historyRowSchema)
        .parse(
          database
            .prepare(
              'SELECT ordinal, migration_id, definition_checksum FROM stendar_lifecycle_migration_history ORDER BY ordinal',
            )
            .all(),
        );
      const first = history.length - ownerAndLaterUnits.length;
      const ownerUnits = history.slice(first);
      if (
        first < 1 ||
        ownerUnits.length !== ownerAndLaterUnits.length ||
        ownerUnits.some(
          (row, index) =>
            row.definition_checksum !==
            migrationUnitChecksum(row.migration_id, ownerAndLaterUnits[index]!),
        )
      ) {
        throw new Error(
          'the installation owner units and the units after them are not the last migration units, so this fixture cannot rebuild the state from before them',
        );
      }
      const firstOrdinal = ownerUnits[0]!.ordinal;
      database.exec('BEGIN IMMEDIATE');
      try {
        database
          .prepare('DELETE FROM stendar_lifecycle_activation_records WHERE migration_ordinal >= ?')
          .run(firstOrdinal);
        database
          .prepare('DELETE FROM stendar_lifecycle_migration_history WHERE ordinal >= ?')
          .run(firstOrdinal);
        for (const { tableName } of setterAssociationUnits) {
          database.exec(`ALTER TABLE ${tableName} DROP COLUMN set_through_association_id`);
        }
        for (const [kind, name] of ownerSchemaObjects) database.exec(`DROP ${kind} ${name}`);
        for (const edit of edits) edit(database);
        database.exec('COMMIT');
      } catch (cause) {
        database.exec('ROLLBACK');
        throw cause;
      }
    } finally {
      database.close();
    }
  };

const firstMemberId = (database: DatabaseSync): string => {
  const rows = z
    .array(z.object({ id: z.string() }))
    .parse(database.prepare('SELECT id FROM stendar_identity_humans ORDER BY created_at').all());
  const first = rows[0];
  if (first === undefined) throw new Error('the installation has no member');
  return first.id;
};

const columnsOf = (database: DatabaseSync, table: string): readonly string[] =>
  z
    .array(z.object({ name: z.string() }))
    .parse(database.prepare(`PRAGMA table_info(${table})`).all())
    .map((column) => column.name);

const copyRow = (
  database: DatabaseSync,
  input: {
    readonly table: string;
    readonly key: string;
    readonly from: string;
    readonly to: string;
  },
): void => {
  const columns = columnsOf(database, input.table);
  const selected = columns.map((column) => (column === input.key ? '?' : column));
  database
    .prepare(
      `INSERT INTO ${input.table} (${columns.join(', ')}) SELECT ${selected.join(', ')} FROM ${input.table} WHERE ${input.key} = ?`,
    )
    .run(input.to, input.from);
};

const withDuplicateMember =
  (second: string): FixtureEdit =>
  (database) => {
    const first = firstMemberId(database);
    copyRow(database, { table: 'stendar_identity_humans', key: 'id', from: first, to: second });
    copyRow(database, {
      table: 'stendar_identity_memberships',
      key: 'human_id',
      from: first,
      to: second,
    });
    copyRow(database, {
      table: 'stendar_identity_passphrase_authenticators',
      key: 'human_id',
      from: first,
      to: second,
    });
  };

const withUnrealProposalTimes: FixtureEdit = (database) => {
  database
    .prepare(
      "INSERT INTO stendar_authority_proposal_assignments (action_id, assignment_version, action_version, plan_digest, material_digest, material_json, decision_epoch, selector_key, route_revision, assigned_human_id, human_authority_epoch, cause, status, runtime_instance_id, assigned_at, resolved_at) VALUES (?, 1, 1, ?, ?, '{}', 1, 'global', 1, ?, 1, 'proposal_accepted', 'invalidated', 'runtime-before-upgrade', '2026-09-31T00:00:00.000Z', '2026-09-31T24:00:00.000Z')",
    )
    .run(
      `act_${randomBytes(16).toString('hex')}`,
      'a'.repeat(64),
      'b'.repeat(64),
      firstMemberId(database),
    );
};

interface SetupMember {
  id: string;
}

const withSetupMembership =
  (setup: SetupMember, present: boolean): FixtureEdit =>
  (database) => {
    setup.id = firstMemberId(database);
    if (present) {
      database
        .prepare(
          "INSERT OR IGNORE INTO stendar_identity_memberships (workspace_id, human_id) VALUES ('default', ?)",
        )
        .run(setup.id);
    } else {
      database.prepare('DELETE FROM stendar_identity_memberships WHERE human_id = ?').run(setup.id);
    }
  };

const doctorReportOf = (stdout: string): DoctorReport | typeof unparsed => {
  const parsed = lastJson(stdout);
  const direct = doctorReportSchema.safeParse(parsed);
  if (direct.success) return direct.data;
  const envelope = doctorEnvelopeSchema.safeParse(parsed);
  return envelope.success ? envelope.data.result : unparsed;
};

const ownerPart = (report: DoctorReport | typeof unparsed): string =>
  isUnparsed(report)
    ? 'unreadable'
    : (() => {
        const part = report.parts.find((candidate) => candidate.kind === 'owner');
        return part === undefined ? 'missing' : `${part.cause}/${part.state ?? ''}`;
      })();

async function settledDoctor(context: ScenarioContext, name: string): Promise<string> {
  const deadline = Date.now() + loginDeadlineMilliseconds;
  let run = await context.runCliResult(['doctor', '--automation'], `${context.passphrase}\n`);
  const refusedLogin = (stdout: string): boolean => {
    const report = doctorReportOf(stdout);
    return !isUnparsed(report) && report.parts.some((part) => part.cause === 'login_refused');
  };
  while (
    run.status === doctorNeedsAction &&
    refusedLogin(run.stdout) &&
    Date.now() < deadline &&
    !context.signal.aborted
  ) {
    await delay(loginRetryMilliseconds, context.signal);
    run = await context.runCliResult(['doctor', '--automation'], `${context.passphrase}\n`);
  }
  context.writeEvidence(name, run.stdout);
  return ownerPart(doctorReportOf(run.stdout));
}

const human = (context: ScenarioContext, args: readonly string[]) =>
  context.runCliResult([...args, '--automation'], `${context.passphrase}\n`);

async function holdState(
  context: ScenarioContext,
  name: string,
): Promise<'on' | 'off' | 'unreadable'> {
  const shown = await human(context, ['restart-hold', 'show']);
  context.writeEvidence(name, evidence(shown));
  const hold = holdSchema.safeParse(resultOf(shown.stdout));
  if (!hold.success) return 'unreadable';
  return hold.data.held ? 'on' : 'off';
}

const emergencyListSchema = z.object({
  kind: z.literal('emergency'),
  restrictions: z.array(z.object({ scopeKey: z.string() }).loose()),
});

async function globalStop(
  context: ScenarioContext,
  name: string,
): Promise<'on' | 'off' | 'unreadable'> {
  const listed = await human(context, ['emergency', 'list']);
  context.writeEvidence(name, evidence(listed));
  const stops = emergencyListSchema.safeParse(resultOf(listed.stdout));
  if (!stops.success) return 'unreadable';
  return stops.data.restrictions.some((stop) => stop.scopeKey === 'global') ? 'on' : 'off';
}

const recoveryCodesSchema = z.object({
  kind: z.literal('recovery-code-set'),
  active: z.object({ remainingCodeCount: z.number().int() }),
});

async function remainingCodes(context: ScenarioContext, name: string): Promise<number | string> {
  const shown = await human(context, ['recovery-codes', 'show']);
  context.writeEvidence(name, evidence(shown));
  const parsed = recoveryCodesSchema.safeParse(resultOf(shown.stdout));
  return parsed.success ? parsed.data.active.remainingCodeCount : 'unreadable';
}

const selectOwner = (
  context: ScenarioContext,
  code: string,
  member?: string,
): Promise<CommandOutcome> =>
  context.startCli(
    [
      'owner',
      'select',
      '--code-fd',
      '3',
      ...(member === undefined ? [] : ['--member', member]),
      '--automation',
    ],
    { input: `${context.passphrase}\n`, inputDescriptor: `${code}\n` },
  ).result;

const refusalOf = (outcome: CommandOutcome): string => {
  if (outcome.status !== rejectionExitCode) return `exit ${String(outcome.status)}`;
  const refused = refusedSchema.safeParse(resultOf(outcome.stdout));
  return refused.success ? refused.data.reason : 'an unreadable refusal';
};

const unknownRecoveryCode = (): string => {
  return Array.from(
    { length: recoveryCodeLength },
    () => RECOVERY_CODE_ALPHABET[randomInt(RECOVERY_CODE_ALPHABET.length)],
  ).join('');
};

interface Prepared {
  readonly codes: readonly string[];
  readonly revokedProbe: () => Promise<boolean>;
}

async function prepare(context: ScenarioContext): Promise<Prepared | string> {
  const replaced = await human(context, ['recovery-codes', 'replace']);
  context.writeEvidence('50-owner-upgrade-recovery-codes.json', JSON.stringify(replaced.status));
  const codes = replaced.stderr
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => /^[0-9A-Z]{4}(?:-[0-9A-Z]{4}){4}$/u.test(line));
  for (const code of codes) context.rememberSecret(code);
  if (replaced.status !== 0 || codes.length < 3) return 'recovery-codes replace showed no codes';
  const issued = await context.runCliWithOutputDescriptor(
    [
      'credential',
      'issue',
      '--kind',
      'agent',
      '--name',
      'Verifier revoked reader',
      '--scope',
      'audit:read',
      '--expires-in',
      '90d',
      '--output-fd',
      '3',
      '--automation',
    ],
    `${context.passphrase}\n`,
  );
  const secret = issued.descriptor.trim();
  context.rememberSecret(secret);
  const issuedResult = z
    .object({ kind: z.literal('credential-issued'), credentialId: z.string() })
    .safeParse(lastJson(issued.stdout));
  if (issued.status !== 0 || !issuedResult.success || secret.length === 0) {
    return 'credential issue failed';
  }
  const described = await context.runCliResult(['describe', 'identity.self.read'], `${secret}\n`);
  if (described.status !== 0) return 'describe with the agent credential failed';
  const operation = parseDescribedOperation(JSON.parse(described.stdout));
  const revoked = await human(context, ['credential', 'revoke', issuedResult.data.credentialId]);
  if (revoked.status !== 0) return 'credential revoke failed';
  const held = await human(context, ['restart-hold', 'set', '--on']);
  if (held.status !== 0) return 'restart-hold set --on failed';
  const stopAuthority = await human(context, [
    'emergency',
    'authority',
    '--capability',
    'stop',
    '--scope',
    'global',
  ]);
  const stopped = await human(context, ['emergency', 'stop', '--scope', 'global']);
  const resumeAuthority = await human(context, [
    'emergency',
    'authority',
    '--capability',
    'resume',
    '--scope',
    'global',
  ]);
  context.writeEvidence(
    '73-owner-upgrade-emergency-stop.json',
    JSON.stringify([stopAuthority, stopped, resumeAuthority].map(evidence)),
  );
  if (stopAuthority.status !== 0 || stopped.status !== 0 || resumeAuthority.status !== 0) {
    return 'the global emergency stop could not be placed with stop and resume authority';
  }
  return {
    codes,
    revokedProbe: async () => {
      const invoked = await context.runCliResult(
        [
          'invoke',
          operation.operationId,
          '--input',
          '{}',
          '--contract-version',
          String(operation.contractVersion),
          '--input-digest',
          operation.inputDigest,
          '--output-digest',
          operation.outputDigest,
          '--contract-digest',
          operation.contractDigest,
        ],
        `${secret}\n`,
      );
      return invoked.status !== 0 && invoked.stdout.includes('"code":"AUTHENTICATION_REJECTED"');
    },
  };
}

async function missingEvidence(
  context: ScenarioContext,
  prepared: Prepared,
  setup: SetupMember,
): Promise<InvariantResult> {
  await context.restartDaemon({ seedState: seedBeforeOwners(withSetupMembership(setup, false)) });
  const failures: string[] = [];
  const owner = await settledDoctor(context, '51-owner-upgrade-missing-doctor.json');
  if (owner !== 'owner_unreachable/approvals-administrator-not-eligible') {
    failures.push(`doctor reported ${owner}`);
  }
  const cleared = await human(context, ['restart-hold', 'set', '--off']);
  context.writeEvidence('52-owner-upgrade-missing-grant.json', evidence(cleared));
  if (cleared.status === 0) failures.push('a grant succeeded while ownership was unresolved');
  if ((await holdState(context, '53-owner-upgrade-missing-hold.json')) !== 'on') {
    failures.push('the restart hold did not stay on');
  }
  const missingResume = await human(context, ['emergency', 'resume', '--scope', 'global']);
  context.writeEvidence('74-owner-upgrade-missing-resume.json', evidence(missingResume));
  if (missingResume.status === 0)
    failures.push('a resume succeeded while ownership was unresolved');
  if ((await globalStop(context, '75-owner-upgrade-missing-stop.json')) !== 'on') {
    failures.push('the emergency stop did not stay in place');
  }
  const before = await remainingCodes(context, '67-owner-upgrade-missing-codes-before.json');
  const selection = await selectOwner(context, prepared.codes[0]!);
  context.writeEvidence('54-owner-upgrade-missing-select.json', evidence(selection));
  if (refusalOf(selection) !== 'not-eligible') {
    failures.push(`a member outside the workspace got ${refusalOf(selection)}`);
  }
  const after = await remainingCodes(context, '68-owner-upgrade-missing-codes-after.json');
  if (typeof before !== 'number' || after !== before) {
    failures.push(
      `the refused selection changed the unused codes from ${String(before)} to ${String(after)}`,
    );
  }
  if (!(await prepared.revokedProbe())) failures.push('the revoked credential worked again');
  return verdict('owner-upgrade-missing-evidence-unresolved', failures);
}

async function knownAssignment(
  context: ScenarioContext,
  prepared: Prepared,
): Promise<InvariantResult> {
  await context.restartDaemon({ seedState: seedBeforeOwners(withUnrealProposalTimes) });
  const failures: string[] = [];
  const owner = await settledDoctor(context, '55-owner-upgrade-known-doctor.json');
  if (owner !== 'owner_confirmed/confirmed') failures.push(`doctor reported ${owner}`);
  if ((await holdState(context, '56-owner-upgrade-known-hold.json')) !== 'on') {
    failures.push('the upgrade cleared the restart hold');
  }
  if ((await globalStop(context, '76-owner-upgrade-known-stop.json')) !== 'on') {
    failures.push('the upgrade lifted the emergency stop');
  }
  if (!(await prepared.revokedProbe())) failures.push('the revoked credential worked again');
  const cleared = await human(context, ['restart-hold', 'set', '--off']);
  context.writeEvidence('57-owner-upgrade-known-grant.json', evidence(cleared));
  if (cleared.status !== 0) failures.push('the upgraded owner could not grant');
  const reheld = await human(context, ['restart-hold', 'set', '--on']);
  if (reheld.status !== 0) failures.push('restart-hold set --on failed');
  return verdict('owner-upgrade-known-assignment', failures);
}

async function conflictingEvidence(
  context: ScenarioContext,
  prepared: Prepared,
  setup: SetupMember,
  second: string,
): Promise<readonly InvariantResult[]> {
  await context.restartDaemon({
    seedState: seedBeforeOwners(withSetupMembership(setup, true), withDuplicateMember(second)),
  });
  const unresolved: string[] = [];
  const owner = await settledDoctor(context, '58-owner-upgrade-duplicate-doctor.json');
  if (owner !== 'owner_unresolved/no-owner-recorded') unresolved.push(`doctor reported ${owner}`);
  const refusedGrant = await human(context, ['restart-hold', 'set', '--off']);
  context.writeEvidence('59-owner-upgrade-duplicate-grant.json', evidence(refusedGrant));
  if (refusedGrant.status === 0) unresolved.push('a grant succeeded with two candidate owners');
  if ((await holdState(context, '60-owner-upgrade-duplicate-hold.json')) !== 'on') {
    unresolved.push('the restart hold did not stay on');
  }
  const duplicateResume = await human(context, ['emergency', 'resume', '--scope', 'global']);
  context.writeEvidence('77-owner-upgrade-duplicate-resume.json', evidence(duplicateResume));
  if (duplicateResume.status === 0) {
    unresolved.push('a resume succeeded with two candidate owners');
  }
  if ((await globalStop(context, '78-owner-upgrade-duplicate-stop.json')) !== 'on') {
    unresolved.push('the emergency stop did not stay in place');
  }
  if (!(await prepared.revokedProbe())) unresolved.push('the revoked credential worked again');

  const selection: string[] = [];
  const notAdministrator = await selectOwner(context, prepared.codes[1]!, second);
  context.writeEvidence(
    '61-owner-upgrade-select-not-administrator.json',
    evidence(notAdministrator),
  );
  if (refusalOf(notAdministrator) !== 'not-approvals-administrator') {
    selection.push(
      `a member who does not manage approval routes got ${refusalOf(notAdministrator)}`,
    );
  }
  const wrong = await selectOwner(context, unknownRecoveryCode());
  context.writeEvidence('62-owner-upgrade-select-wrong-code.json', evidence(wrong));
  if (refusalOf(wrong) !== 'wrong-code') {
    selection.push(`a wrong code got ${refusalOf(wrong)}`);
  }
  const before = await remainingCodes(context, '69-owner-upgrade-codes-before-select.json');
  const selected = await selectOwner(context, prepared.codes[1]!);
  context.writeEvidence('63-owner-upgrade-select.json', evidence(selected));
  const selectedOwner = selectedSchema.safeParse(resultOf(selected.stdout));
  if (selected.status !== 0 || !selectedOwner.success) {
    selection.push(`the selection with an unused code exited ${String(selected.status)}`);
  } else if (selectedOwner.data.ownerId !== setup.id) {
    selection.push('the selection recorded a member other than the one who logged in');
  }
  const reused = await selectOwner(context, prepared.codes[1]!);
  if (refusalOf(reused) !== 'owner-already-recorded') {
    selection.push(`a second selection got ${refusalOf(reused)}`);
  }
  const spent = await remainingCodes(context, '70-owner-upgrade-codes-after-select.json');
  if (typeof before !== 'number' || spent !== before - 1) {
    selection.push(
      `the selection changed the unused codes from ${String(before)} to ${String(spent)}`,
    );
  }

  const restart: string[] = [];
  await context.restartDaemon();
  const after = await settledDoctor(context, '64-owner-upgrade-restart-doctor.json');
  if (after !== 'owner_confirmed/confirmed') restart.push(`doctor reported ${after}`);
  if ((await holdState(context, '65-owner-upgrade-restart-hold.json')) !== 'on') {
    restart.push('the restart hold did not stay on until the owner cleared it');
  }
  if ((await globalStop(context, '79-owner-upgrade-restart-stop.json')) !== 'on') {
    restart.push('the emergency stop did not stay in place until the owner resumed');
  }
  const again = await selectOwner(context, prepared.codes[2]!);
  if (refusalOf(again) !== 'owner-already-recorded') {
    restart.push(`a selection after the restart got ${refusalOf(again)}`);
  }
  const kept = await remainingCodes(context, '71-owner-upgrade-codes-after-restart.json');
  if (typeof spent !== 'number' || kept !== spent) {
    restart.push(`the restart changed the unused codes from ${String(spent)} to ${String(kept)}`);
  }
  const cleared = await human(context, ['restart-hold', 'set', '--off']);
  context.writeEvidence('66-owner-upgrade-restart-grant.json', evidence(cleared));
  if (cleared.status !== 0) restart.push('the selected owner could not grant after a restart');
  if ((await holdState(context, '72-owner-upgrade-restart-hold-cleared.json')) !== 'off') {
    restart.push('the owner cleared the hold but it still read as on');
  }
  const resumed = await human(context, ['emergency', 'resume', '--scope', 'global']);
  context.writeEvidence('80-owner-upgrade-restart-resume.json', evidence(resumed));
  if (resumed.status !== 0) restart.push('the selected owner could not resume after a restart');
  if ((await globalStop(context, '81-owner-upgrade-restart-stop-lifted.json')) !== 'off') {
    restart.push('the owner resumed but the emergency stop still read as in place');
  }
  if (!(await prepared.revokedProbe())) restart.push('the revoked credential worked again');
  return [
    verdict('owner-upgrade-conflict-unresolved', unresolved),
    verdict('owner-upgrade-authorized-selection', selection),
    verdict('owner-upgrade-selection-survives-restart', restart),
  ];
}

const ownerUpgradeInvariantIds = [
  'owner-upgrade-missing-evidence-unresolved',
  'owner-upgrade-known-assignment',
  'owner-upgrade-conflict-unresolved',
  'owner-upgrade-authorized-selection',
  'owner-upgrade-selection-survives-restart',
] as const;

export const principalOwnerUpgradeScenario: ScenarioModule = {
  name: 'principal-owner-upgrade',
  invariantIds: ownerUpgradeInvariantIds,
  prerequisites: [],
  applicability: {
    local: true,
    ci: ['ubuntu'],
    build: 'any',
    platforms: ['linux'],
    terminal: 'none',
  },
  artifacts: [
    '50-owner-upgrade-recovery-codes.json',
    '51-owner-upgrade-missing-doctor.json',
    '52-owner-upgrade-missing-grant.json',
    '53-owner-upgrade-missing-hold.json',
    '54-owner-upgrade-missing-select.json',
    '55-owner-upgrade-known-doctor.json',
    '56-owner-upgrade-known-hold.json',
    '57-owner-upgrade-known-grant.json',
    '58-owner-upgrade-duplicate-doctor.json',
    '59-owner-upgrade-duplicate-grant.json',
    '60-owner-upgrade-duplicate-hold.json',
    '61-owner-upgrade-select-not-administrator.json',
    '62-owner-upgrade-select-wrong-code.json',
    '63-owner-upgrade-select.json',
    '64-owner-upgrade-restart-doctor.json',
    '65-owner-upgrade-restart-hold.json',
    '66-owner-upgrade-restart-grant.json',
    '67-owner-upgrade-missing-codes-before.json',
    '68-owner-upgrade-missing-codes-after.json',
    '69-owner-upgrade-codes-before-select.json',
    '70-owner-upgrade-codes-after-select.json',
    '71-owner-upgrade-codes-after-restart.json',
    '72-owner-upgrade-restart-hold-cleared.json',
    '73-owner-upgrade-emergency-stop.json',
    '74-owner-upgrade-missing-resume.json',
    '75-owner-upgrade-missing-stop.json',
    '76-owner-upgrade-known-stop.json',
    '77-owner-upgrade-duplicate-resume.json',
    '78-owner-upgrade-duplicate-stop.json',
    '79-owner-upgrade-restart-stop.json',
    '80-owner-upgrade-restart-resume.json',
    '81-owner-upgrade-restart-stop-lifted.json',
  ],
  ownedProcess: 'runner-daemon',
  daemon: { kind: 'production-entry-own-installation' },
  phases: {
    mutation: async (context) => {
      const prepared = await prepare(context);
      if (typeof prepared === 'string') {
        return ownerUpgradeInvariantIds.map((id) => failed(id, prepared));
      }
      const second = `hum_${randomBytes(16).toString('hex')}`;
      const setup: SetupMember = { id: '' };
      return [
        await knownAssignment(context, prepared),
        await missingEvidence(context, prepared, setup),
        ...(await conflictingEvidence(context, prepared, setup, second)),
      ];
    },
  },
};
