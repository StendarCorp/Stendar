import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { z } from 'zod';

import { delay } from '../bounded-io.js';
import { failed, passed } from '../scenario-support.js';
import type { InvariantResult, ScenarioContext, ScenarioModule } from '../types.js';
import { builtCliEntry, builtDaemonEntry } from '../types.js';

const writtenSchema = z.object({
  kind: z.literal('support-bundle-written'),
  file: z.string(),
  sentToStendar: z.literal(false),
  logLines: z.number().int().nonnegative().nullable(),
  auditRecords: z.number().int().nonnegative().nullable(),
});

const bundleSchema = z.object({
  kind: z.literal('stendar-support-bundle'),
  stendarVersion: z.string().min(1),
  platform: z.object({ os: z.string(), node: z.string() }),
  doctor: z.object({ parts: z.array(z.object({ cause: z.string() })) }),
  daemonLog: z.union([
    z.object({ kind: z.literal('read'), lines: z.array(z.unknown()) }),
    z.object({ kind: z.literal('not_read'), reason: z.string(), code: z.string() }),
  ]),
  audit: z.union([
    z.object({
      kind: z.literal('read'),
      complete: z.boolean(),
      records: z.array(z.object({ eventType: z.string(), recordedAt: z.string() })),
    }),
    z.object({ kind: z.literal('not_read'), reason: z.string() }),
  ]),
});

type Bundle = z.infer<typeof bundleSchema>;

const nothingSentStatement = 'Stendar sent nothing.';
const supportAddress = 'support@stendar.com';
const ownerOnly = 0o600;
const retryMilliseconds = 5_000;
const stabilityDeadlineMilliseconds = 75_000;
const healthyCauses = ['running', 'enrolled'] as const;

interface BundleRun {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly file: string;
  readonly bundle: BundleRead;
}

type BundleRead =
  | { readonly kind: 'parsed'; readonly bundle: Bundle }
  | { readonly kind: 'unparsed' };

const unparsed: BundleRead = { kind: 'unparsed' };

const parsedBundle = (file: string): BundleRead => {
  if (!existsSync(file)) return unparsed;
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return unparsed;
  }
  const parsed = bundleSchema.safeParse(value);
  return parsed.success ? { kind: 'parsed', bundle: parsed.data } : unparsed;
};

const writeBundle = async (context: ScenarioContext, attempt: number): Promise<BundleRun> => {
  const file = join(context.scratchRoot, `support-bundle-${String(attempt)}.json`);
  const run = await context.runCliResult(
    ['support-bundle', file, '--automation'],
    `${context.passphrase}\n`,
  );
  return { ...run, file, bundle: parsedBundle(file) };
};

const bundleEvidence = (bundle: Bundle) => ({
  kind: 'parsed',
  doctorCauses: bundle.doctor.parts.map((part) => part.cause),
  audit:
    bundle.audit.kind === 'read'
      ? { kind: 'read', records: bundle.audit.records.length }
      : bundle.audit,
  daemonLog:
    bundle.daemonLog.kind === 'read'
      ? { kind: 'read', lines: bundle.daemonLog.lines.length }
      : bundle.daemonLog,
});

const loginRefused = (run: BundleRun): boolean =>
  run.bundle.kind === 'parsed' &&
  run.bundle.bundle.audit.kind === 'not_read' &&
  run.bundle.bundle.audit.reason === 'login_refused';

const writtenVerdict = (run: BundleRun): InvariantResult => {
  const id = 'support-bundle-written';
  if (run.status !== 0) return failed(id, `support-bundle exited ${String(run.status)}`);
  let printed: unknown;
  try {
    printed = JSON.parse(run.stdout);
  } catch {
    return failed(id, 'support-bundle did not print a JSON result');
  }
  const result = writtenSchema.safeParse(printed);
  if (!result.success) return failed(id, 'support-bundle printed another result');
  if (result.data.file !== run.file) return failed(id, 'the result named another file');
  if (run.bundle.kind === 'unparsed') return failed(id, 'the bundle file did not parse');
  return (statSync(run.file).mode & 0o777) === ownerOnly
    ? passed(id)
    : failed(id, 'the bundle file is readable by other accounts');
};

const contentsVerdict = (run: BundleRun): InvariantResult => {
  const id = 'support-bundle-contents';
  if (run.bundle.kind === 'unparsed') return failed(id, 'the bundle file did not parse');
  const { bundle } = run.bundle;
  const missing = healthyCauses.filter(
    (cause) => !bundle.doctor.parts.some((part) => part.cause === cause),
  );
  if (missing.length > 0) return failed(id, `the doctor report lacked ${missing.join(', ')}`);
  if (bundle.daemonLog.kind !== 'read') {
    return failed(id, `the daemon log was not read: ${bundle.daemonLog.code}`);
  }
  if (bundle.audit.kind !== 'read') return failed(id, `audit was not read: ${bundle.audit.reason}`);
  return bundle.audit.records.length > 0
    ? passed(id)
    : failed(id, 'the bundle held no audit event types after earlier scenarios wrote audit');
};

const statementVerdict = (run: BundleRun): InvariantResult => {
  const id = 'support-bundle-nothing-sent';
  return run.stderr.includes(nothingSentStatement) && run.stderr.includes(supportAddress)
    ? passed(id)
    : failed(id, 'stderr did not say that nothing was sent and where the user may email the file');
};

const secretVerdict = (context: ScenarioContext, runs: readonly BundleRun[]): InvariantResult => {
  const id = 'support-bundle-no-passphrase';
  const printed = runs.flatMap((run) => [
    run.stdout,
    run.stderr,
    existsSync(run.file) ? readFileSync(run.file, 'utf8') : '',
  ]);
  return printed.some((text) => text.includes(context.passphrase))
    ? failed(id, 'an output or bundle file carried the login passphrase')
    : passed(id);
};

export const supportBundleScenario: ScenarioModule = {
  name: 'support-bundle',
  invariantIds: [
    'support-bundle-written',
    'support-bundle-contents',
    'support-bundle-nothing-sent',
    'support-bundle-no-passphrase',
  ],
  prerequisites: ['credential-revocation'],
  entrypoints: [builtDaemonEntry, builtCliEntry],
  applicability: {
    local: true,
    ci: ['ubuntu'],
    build: 'any',
    platforms: ['linux'],
    terminal: 'none',
  },
  artifacts: ['60-support-bundle.json'],
  ownedProcess: 'runner-daemon',
  daemon: { kind: 'production-entry' },
  phases: {
    mutation: async (context) => {
      const deadline = Date.now() + stabilityDeadlineMilliseconds;
      let last = await writeBundle(context, 0);
      const runs = [last];
      while (loginRefused(last) && Date.now() < deadline && !context.signal.aborted) {
        await delay(retryMilliseconds, context.signal);
        last = await writeBundle(context, runs.length);
        runs.push(last);
      }
      context.writeEvidence(
        '60-support-bundle.json',
        JSON.stringify({
          attempts: runs.length,
          status: last.status,
          stdout: last.stdout,
          stderr: last.stderr,
          bundle: last.bundle.kind === 'parsed' ? bundleEvidence(last.bundle.bundle) : last.bundle,
        }),
      );
      return [
        writtenVerdict(last),
        contentsVerdict(last),
        statementVerdict(last),
        secretVerdict(context, runs),
      ];
    },
  },
};
