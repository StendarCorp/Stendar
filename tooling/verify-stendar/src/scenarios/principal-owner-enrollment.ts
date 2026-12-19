import { randomInt } from 'node:crypto';
import { RECOVERY_CODE_ALPHABET } from '@stendar/core/secret-forms';
import { z } from 'zod';

import { delay } from '../bounded-io.js';
import { failed, isUnparsed, passed, unparsed, verdict } from '../scenario-support.js';
import type { InvariantResult, ScenarioContext, ScenarioModule } from '../types.js';

const ownerEstablished = 'identity.owner.established';
const rejectionExitCode = 2;
const doctorNeedsAction = 5;
const loginRetryMilliseconds = 5_000;
const loginDeadlineMilliseconds = 75_000;
const auditReadPageLimit = 100;

const doctorReportSchema = z.object({
  kind: z.literal('doctor'),
  parts: z.array(z.object({ kind: z.string(), cause: z.string() })),
});

const doctorEnvelopeSchema = z.object({ requestId: z.string(), result: doctorReportSchema });

const readPageSchema = z.object({
  accepted: z.literal(true),
  records: z.array(z.object({ id: z.string(), ordinal: z.number().int(), eventType: z.string() })),
  nextCursor: z.string().nullable(),
});

const setupAnswerSchema = z.union([
  z.object({ requestId: z.string(), result: z.object({ kind: z.literal('initialized') }) }),
  z.object({ kind: z.literal('initialized') }),
]);

const selectRefusedSchema = z.union([
  z.object({
    requestId: z.string(),
    result: z.object({ kind: z.literal('owner-select-refused'), reason: z.string() }),
  }),
  z.object({ kind: z.literal('owner-select-refused'), reason: z.string() }),
]);

type DoctorReport = z.infer<typeof doctorReportSchema>;

interface OwnerRecord {
  readonly id: string;
  readonly ordinal: number;
}

const lastJson = (stdout: string): unknown => {
  try {
    return JSON.parse(stdout.trim().split('\n').at(-1) ?? '');
  } catch {
    return unparsed;
  }
};

const doctorReportOf = (run: {
  readonly status: number | null;
  readonly stdout: string;
}): DoctorReport | typeof unparsed => {
  const parsed = lastJson(run.stdout);
  const direct = doctorReportSchema.safeParse(parsed);
  if (direct.success) return direct.data;
  const envelope = doctorEnvelopeSchema.safeParse(parsed);
  return envelope.success ? envelope.data.result : unparsed;
};

const ownerCause = (report: DoctorReport | typeof unparsed): string =>
  isUnparsed(report)
    ? 'unreadable'
    : (report.parts.find((part) => part.kind === 'owner')?.cause ?? 'missing');

const refusedLogin = (report: DoctorReport | typeof unparsed): boolean =>
  !isUnparsed(report) && report.parts.some((part) => part.cause === 'login_refused');

async function settledDoctor(
  context: ScenarioContext,
  evidenceName: string,
): Promise<DoctorReport | typeof unparsed> {
  const deadline = Date.now() + loginDeadlineMilliseconds;
  let run = await context.runCliResult(['doctor', '--automation'], `${context.passphrase}\n`);
  while (
    run.status === doctorNeedsAction &&
    refusedLogin(doctorReportOf(run)) &&
    Date.now() < deadline &&
    !context.signal.aborted
  ) {
    await delay(loginRetryMilliseconds, context.signal);
    run = await context.runCliResult(['doctor', '--automation'], `${context.passphrase}\n`);
  }
  context.writeEvidence(evidenceName, run.stdout);
  return doctorReportOf(run);
}

async function ownerRecords(
  context: ScenarioContext,
  evidenceName: string,
): Promise<readonly OwnerRecord[]> {
  const pages: unknown[] = [];
  const records: OwnerRecord[] = [];
  let cursor: string | null = null;
  for (let pageCount = 0; pageCount < auditReadPageLimit; pageCount += 1) {
    const stdout = await context.runCli(
      [
        'audit',
        'read',
        '--limit',
        '50',
        '--automation',
        ...(cursor === null ? [] : ['--cursor', cursor]),
      ],
      `${context.passphrase}\n`,
    );
    const page = readPageSchema.parse(JSON.parse(stdout));
    pages.push(page);
    records.push(
      ...page.records
        .filter((record) => record.eventType === ownerEstablished)
        .map((record) => ({ id: record.id, ordinal: record.ordinal })),
    );
    cursor = page.nextCursor;
    if (cursor === null) {
      context.writeEvidence(evidenceName, JSON.stringify(pages));
      return records;
    }
  }
  context.writeEvidence(evidenceName, JSON.stringify(pages));
  throw new Error(`audit read still named a next page after ${auditReadPageLimit} pages`);
}

const sameRecords = (left: readonly OwnerRecord[], right: readonly OwnerRecord[]): boolean =>
  left.length === right.length && left.every((record, index) => record.id === right[index]?.id);

async function confirmedAtSetup(
  context: ScenarioContext,
): Promise<{ readonly result: InvariantResult; readonly records: readonly OwnerRecord[] }> {
  const report = await settledDoctor(context, '40-owner-doctor.json');
  const records = await ownerRecords(context, '41-owner-audit.json');
  const failures: string[] = [];
  const cause = ownerCause(report);
  if (cause !== 'owner_confirmed') {
    failures.push(`doctor reported the owner as ${cause}`);
  }
  if (records.length !== 1) {
    failures.push(`the audit held ${records.length} owner records after setup`);
  }
  return { result: verdict('owner-enrollment-confirmed', failures), records };
}

async function secondSetupKeepsOwner(
  context: ScenarioContext,
  before: readonly OwnerRecord[],
): Promise<InvariantResult> {
  const id = 'owner-second-setup-keeps-owner';
  const second = await context.runCliResult(
    ['setup', '--route', 'global', '--recovery-codes', 'decline', '--automation'],
    `${context.passphrase}\n`,
  );
  context.writeEvidence(
    '42-owner-second-setup.json',
    JSON.stringify({ status: second.status, stdout: second.stdout }),
  );
  if (second.status !== 0) return failed(id, `a second setup exited ${String(second.status)}`);
  if (!setupAnswerSchema.safeParse(lastJson(second.stdout)).success) {
    return failed(id, 'a second setup did not report the installation as initialized');
  }
  const after = await ownerRecords(context, '43-owner-audit-after-setup.json');
  return sameRecords(before, after)
    ? passed(id)
    : failed(id, `a second setup left ${after.length} owner records`);
}

async function selectionRefused(
  context: ScenarioContext,
  before: readonly OwnerRecord[],
): Promise<InvariantResult> {
  const id = 'owner-select-refused-after-enrollment';
  const code = Array.from(
    { length: 20 },
    () => RECOVERY_CODE_ALPHABET[randomInt(RECOVERY_CODE_ALPHABET.length)],
  ).join('');
  context.rememberSecret(code);
  const run = await context.startCli(['owner', 'select', '--code-fd', '3', '--automation'], {
    input: `${context.passphrase}\n`,
    inputDescriptor: `${code}\n`,
  }).result;
  context.writeEvidence(
    '44-owner-select.json',
    JSON.stringify({ status: run.status, stdout: run.stdout }),
  );
  if (run.status !== rejectionExitCode) {
    return failed(id, `owner select exited ${String(run.status)}`);
  }
  const refused = selectRefusedSchema.safeParse(lastJson(run.stdout));
  if (!refused.success) return failed(id, 'owner select did not print a refusal');
  const reason = 'result' in refused.data ? refused.data.result.reason : refused.data.reason;
  if (reason !== 'owner-already-recorded') {
    return failed(id, `owner select was refused as ${reason}`);
  }
  const after = await ownerRecords(context, '45-owner-audit-after-select.json');
  return sameRecords(before, after)
    ? passed(id)
    : failed(id, `a refused selection left ${after.length} owner records`);
}

async function restartKeepsOwner(
  context: ScenarioContext,
  before: readonly OwnerRecord[],
): Promise<InvariantResult> {
  await context.restartDaemon();
  const report = await settledDoctor(context, '46-owner-doctor-after-restart.json');
  const after = await ownerRecords(context, '47-owner-audit-after-restart.json');
  const failures: string[] = [];
  const cause = ownerCause(report);
  if (cause !== 'owner_confirmed') {
    failures.push(`doctor reported the owner as ${cause} after a restart`);
  }
  if (!sameRecords(before, after)) {
    failures.push(`the audit held ${after.length} owner records after a restart`);
  }
  return verdict('owner-restart-keeps-owner', failures);
}

export const principalOwnerEnrollmentScenario: ScenarioModule = {
  name: 'principal-owner-enrollment',
  invariantIds: [
    'owner-enrollment-confirmed',
    'owner-second-setup-keeps-owner',
    'owner-select-refused-after-enrollment',
    'owner-restart-keeps-owner',
  ],
  prerequisites: ['daemon-and-doctor'],
  applicability: {
    local: true,
    ci: ['ubuntu'],
    build: 'any',
    platforms: ['linux'],
    terminal: 'none',
  },
  artifacts: [
    '40-owner-doctor.json',
    '41-owner-audit.json',
    '42-owner-second-setup.json',
    '43-owner-audit-after-setup.json',
    '44-owner-select.json',
    '45-owner-audit-after-select.json',
    '46-owner-doctor-after-restart.json',
    '47-owner-audit-after-restart.json',
  ],
  ownedProcess: 'runner-daemon',
  daemon: { kind: 'production-entry' },
  phases: {
    mutation: async (context) => {
      const setup = await confirmedAtSetup(context);
      if (setup.records.length !== 1) {
        return [
          setup.result,
          failed('owner-second-setup-keeps-owner', 'not reached'),
          failed('owner-select-refused-after-enrollment', 'not reached'),
          failed('owner-restart-keeps-owner', 'not reached'),
        ];
      }
      return [
        setup.result,
        await secondSetupKeepsOwner(context, setup.records),
        await selectionRefused(context, setup.records),
        await restartKeepsOwner(context, setup.records),
      ];
    },
  },
};
