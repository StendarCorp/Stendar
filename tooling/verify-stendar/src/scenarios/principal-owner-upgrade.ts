import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { RECOVERY_CODE_ALPHABET } from '@stendar/core/secret-forms';
import { canonicalJsonSha256 } from '@stendar/control/contracts';
import { OWNER_PERSISTENCE_DEFINITIONS } from '@stendar/control/identity/owner/assembly';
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
  definition: (typeof OWNER_PERSISTENCE_DEFINITIONS)[number],
): string =>
  canonicalJsonSha256({
    id: unitId,
    kind: 'transactional',
    compatibilityClass: 'backward_compatible',
    semantics: 'production-composition-v1',
    definition: { createStatement: definition.createStatement, factId: definition.factId },
  });

const historyRowSchema = z.object({
  ordinal: z.number().int(),
  migration_id: z.string(),
  definition_checksum: z.string(),
});

const ownerSchemaObjects = [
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
      const first = history.length - OWNER_PERSISTENCE_DEFINITIONS.length;
      const ownerUnits = history.slice(first);
      if (
        first < 1 ||
        ownerUnits.length !== OWNER_PERSISTENCE_DEFINITIONS.length ||
        ownerUnits.some(
          (row, index) =>
            row.definition_checksum !==
            migrationUnitChecksum(row.migration_id, OWNER_PERSISTENCE_DEFINITIONS[index]!),
        )
      ) {
        throw new Error(
          'the installation owner units are not the last migration units, so this fixture cannot rebuild the state from before them',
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

const withMemberState =
  (member: string, state: 'active' | 'inactive'): FixtureEdit =>
  (database) => {
    database
      .prepare('UPDATE stendar_identity_humans SET authority_state = ? WHERE id = ?')
      .run(state, member);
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
  const bytes = randomBytes(recoveryCodeLength);
  return [...bytes]
    .map((byte) => RECOVERY_CODE_ALPHABET[byte % RECOVERY_CODE_ALPHABET.length])
    .join('');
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
  second: string,
): Promise<InvariantResult> {
  await context.restartDaemon({
    seedState: seedBeforeOwners(withDuplicateMember(second), withMemberState(second, 'inactive')),
  });
  const failures: string[] = [];
  const owner = await settledDoctor(context, '51-owner-upgrade-missing-doctor.json');
  if (owner !== 'owner_unresolved/no-owner-recorded') failures.push(`doctor reported ${owner}`);
  const cleared = await human(context, ['restart-hold', 'set', '--off']);
  context.writeEvidence('52-owner-upgrade-missing-grant.json', evidence(cleared));
  if (cleared.status === 0) failures.push('a grant succeeded while ownership was unresolved');
  if ((await holdState(context, '53-owner-upgrade-missing-hold.json')) !== 'on') {
    failures.push('the restart hold did not stay on');
  }
  const selection = await selectOwner(context, unknownRecoveryCode(), second);
  context.writeEvidence('54-owner-upgrade-missing-select.json', evidence(selection));
  if (selection.status === 0) failures.push('an inactive member selected themselves');
  if (!(await prepared.revokedProbe())) failures.push('the revoked credential worked again');
  return verdict('owner-upgrade-missing-evidence-unresolved', failures);
}

async function knownAssignment(
  context: ScenarioContext,
  prepared: Prepared,
): Promise<InvariantResult> {
  await context.restartDaemon({ seedState: seedBeforeOwners() });
  const failures: string[] = [];
  const owner = await settledDoctor(context, '55-owner-upgrade-known-doctor.json');
  if (owner !== 'owner_confirmed/confirmed') failures.push(`doctor reported ${owner}`);
  if ((await holdState(context, '56-owner-upgrade-known-hold.json')) !== 'on') {
    failures.push('the upgrade cleared the restart hold');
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
  second: string,
): Promise<readonly InvariantResult[]> {
  await context.restartDaemon({ seedState: seedBeforeOwners(withMemberState(second, 'active')) });
  const unresolved: string[] = [];
  const owner = await settledDoctor(context, '58-owner-upgrade-duplicate-doctor.json');
  if (owner !== 'owner_unresolved/no-owner-recorded') unresolved.push(`doctor reported ${owner}`);
  const refusedGrant = await human(context, ['restart-hold', 'set', '--off']);
  context.writeEvidence('59-owner-upgrade-duplicate-grant.json', evidence(refusedGrant));
  if (refusedGrant.status === 0) unresolved.push('a grant succeeded with two candidate owners');
  if ((await holdState(context, '60-owner-upgrade-duplicate-hold.json')) !== 'on') {
    unresolved.push('the restart hold did not stay on');
  }
  if (!(await prepared.revokedProbe())) unresolved.push('the revoked credential worked again');

  const selection: string[] = [];
  const noCodes = await selectOwner(context, prepared.codes[1]!, second);
  context.writeEvidence('61-owner-upgrade-select-no-codes.json', evidence(noCodes));
  if (refusalOf(noCodes) !== 'no-recovery-codes') {
    selection.push(`a member without codes got ${refusalOf(noCodes)}`);
  }
  const wrong = await selectOwner(context, unknownRecoveryCode());
  context.writeEvidence('62-owner-upgrade-select-wrong-code.json', evidence(wrong));
  if (refusalOf(wrong) !== 'wrong-code') {
    selection.push(`a wrong code got ${refusalOf(wrong)}`);
  }
  const selected = await selectOwner(context, prepared.codes[1]!);
  context.writeEvidence('63-owner-upgrade-select.json', evidence(selected));
  if (selected.status !== 0 || !selectedSchema.safeParse(resultOf(selected.stdout)).success) {
    selection.push(`the selection with an unused code exited ${String(selected.status)}`);
  }
  const reused = await selectOwner(context, prepared.codes[1]!);
  if (refusalOf(reused) !== 'owner-already-recorded') {
    selection.push(`a second selection got ${refusalOf(reused)}`);
  }

  const restart: string[] = [];
  await context.restartDaemon();
  const after = await settledDoctor(context, '64-owner-upgrade-restart-doctor.json');
  if (after !== 'owner_confirmed/confirmed') restart.push(`doctor reported ${after}`);
  if ((await holdState(context, '65-owner-upgrade-restart-hold.json')) !== 'on') {
    restart.push('the restart hold did not stay on until the owner cleared it');
  }
  const cleared = await human(context, ['restart-hold', 'set', '--off']);
  context.writeEvidence('66-owner-upgrade-restart-grant.json', evidence(cleared));
  if (cleared.status !== 0) restart.push('the selected owner could not grant after a restart');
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
    '61-owner-upgrade-select-no-codes.json',
    '62-owner-upgrade-select-wrong-code.json',
    '63-owner-upgrade-select.json',
    '64-owner-upgrade-restart-doctor.json',
    '65-owner-upgrade-restart-hold.json',
    '66-owner-upgrade-restart-grant.json',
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
      return [
        await knownAssignment(context, prepared),
        await missingEvidence(context, prepared, second),
        ...(await conflictingEvidence(context, prepared, second)),
      ];
    },
  },
};
