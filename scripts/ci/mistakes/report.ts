import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { Schema } from 'effect';

import { runLogged } from '../logged-run.ts';
import { registryPath, selectedCaseSchema } from './cases.ts';
import { judgmentSchema } from './judge.ts';

export interface Comparison {
  readonly base: string;
  readonly head: string;
  readonly merged: string;
}

export const mistakeReportSchema = Schema.Struct({
  base: Schema.String,
  head: Schema.String,
  merged: Schema.String,
  setupMilliseconds: Schema.Number,
  cases: Schema.Array(
    Schema.Struct({
      ...selectedCaseSchema.fields,
      command: Schema.NullOr(Schema.String),
      judgment: judgmentSchema,
    }),
  ),
});

export type MistakeReport = typeof mistakeReportSchema.Type;
type CaseReport = MistakeReport['cases'][number];

export interface MistakeSummary {
  readonly problem: string | null;
  readonly report: string | null;
  readonly cases: readonly {
    readonly id: string;
    readonly outcome: CaseReport['judgment']['outcome'];
    readonly detail: string;
  }[];
}

const toolVariables = [
  'PATH',
  'HOME',
  'TMPDIR',
  'CI',
  'COREPACK_HOME',
  'COREPACK_ENABLE_DOWNLOAD_PROMPT',
  'PNPM_HOME',
  'XDG_CACHE_HOME',
  'XDG_DATA_HOME',
  'pnpm_config_cache_dir',
  'npm_config_cache',
  'npm_config_nodedir',
  'DO_NOT_TRACK',
  'TURBO_TELEMETRY_DISABLED',
];
const downloadVariables = [
  'NPM_CONFIG_USERCONFIG',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
];

const only = (names: readonly string[]): Record<string, string | undefined> => ({
  ...Object.fromEntries(
    names
      .filter((name) => process.env[name] !== undefined)
      .map((name) => [name, process.env[name]]),
  ),
  pnpm_config_verify_deps_before_run: 'false',
});

export const testEnvironment = () => only(toolVariables);
const setupEnvironment = () => only([...toolVariables, ...downloadVariables]);

const ranOn = ({ merged }: Comparison, { judgment }: CaseReport): boolean => {
  if (judgment.outcome === 'inconclusive') return true;
  const { clean, edited, restored } = judgment.runs;
  return (
    clean.commit === merged &&
    restored.commit === merged &&
    edited.commit !== merged &&
    clean.implementation === restored.implementation &&
    clean.implementation !== edited.implementation
  );
};

function readReport(path: string, comparison: Comparison): MistakeReport {
  const report = Schema.decodeUnknownSync(mistakeReportSchema, { onExcessProperty: 'error' })(
    JSON.parse(readFileSync(path, 'utf8')),
  );
  if (
    report.base !== comparison.base ||
    report.head !== comparison.head ||
    report.merged !== comparison.merged ||
    !report.cases.every((each) => ranOn(comparison, each))
  )
    throw new Error('Expected a report of this comparison');
  return report;
}

export function reportMistakes({
  cwd,
  evidenceDirectory,
  ...comparison
}: Comparison & {
  readonly cwd: string;
  readonly evidenceDirectory: string;
}): MistakeSummary {
  if (!existsSync(join(cwd, registryPath))) return { problem: null, report: null, cases: [] };
  const { base, head, merged } = comparison;
  const directory = join(evidenceDirectory, 'mistake-cases');
  const report = join(directory, 'report.json');
  const log = join(evidenceDirectory, 'mistake-cases.log');
  const { status } = runLogged({
    log,
    run: (descriptor) =>
      spawnSync(
        process.execPath,
        [join(cwd, 'scripts/ci/mistakes/run.ts'), base, head, merged, directory],
        { cwd, env: setupEnvironment(), stdio: ['ignore', descriptor, descriptor] },
      ),
  });
  const unread = (why: string): MistakeSummary => ({
    problem: `${why}; read ${log}`,
    report: null,
    cases: [],
  });
  if (status !== 0) return unread(`the mistake cases exited ${status}`);
  if (existsSync(join(directory, 'checkout')))
    return unread('the mistake cases left their checkout behind');
  try {
    const { cases } = readReport(report, comparison);
    return {
      problem: null,
      report,
      cases: cases.map(({ id, judgment: { outcome, detail } }) => ({ id, outcome, detail })),
    };
  } catch {
    return unread('the mistake cases left no report of this comparison');
  }
}
