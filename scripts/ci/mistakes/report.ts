import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';

import { Schema } from 'effect';

import { runLogged } from '../logged-run.ts';
import { registryPath, type SelectedCase } from './cases.ts';
import { judge, runRecordSchema, type Judgment, type RunRecords } from './judge.ts';
import {
  messageOf,
  phases,
  planMistakes,
  setupEnvironment,
  type Comparison,
  type PlannedMistake,
} from './plan.ts';

interface MistakeReport extends Comparison {
  readonly milliseconds: number;
  readonly cases: readonly (SelectedCase &
    Judgment & { readonly command: string | null; readonly runs: RunRecords })[];
}

export interface MistakeSummary {
  readonly problem: string | null;
  readonly report: string | null;
  readonly cases: readonly (Judgment & { readonly id: string })[];
}

function recordsOf(directory: string, id: string): RunRecords {
  const records: RunRecords = {};
  for (const phase of phases)
    try {
      records[phase] = Schema.decodeUnknownSync(runRecordSchema)(
        JSON.parse(readFileSync(join(directory, `${id}-${phase}.json`), 'utf8')),
      );
    } catch {
      continue;
    }
  return records;
}

export function concludeMistakes({
  planned,
  directory,
  problem,
  ...facts
}: Omit<MistakeReport, 'cases'> & {
  readonly planned: readonly PlannedMistake[];
  readonly directory: string;
  readonly problem: string | null;
}): MistakeReport {
  const unfinished =
    problem ??
    (existsSync(join(directory, 'checkout'))
      ? 'the mistake runner left its checkout behind'
      : null);
  return {
    ...facts,
    cases: planned.map(({ mistake, plan }) => {
      const runs = recordsOf(directory, mistake.id);
      return {
        ...mistake,
        command: 'problem' in plan ? null : plan.command.shown,
        ...(unfinished === null
          ? judge({ mistake, plan }, runs)
          : { outcome: 'inconclusive', detail: unfinished }),
        runs,
      };
    }),
  };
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
  const { base, merged } = comparison;
  const directory = join(evidenceDirectory, 'mistake-cases');
  const log = join(evidenceDirectory, 'mistake-cases.log');
  let planned: readonly PlannedMistake[] = [];
  try {
    mkdirSync(directory, { mode: 0o700 });
    planned = planMistakes({ cwd, directory, base, merged });
    if (planned.length === 0) return { problem: null, report: null, cases: [] };
    const started = performance.now();
    const { status } = runLogged({
      log,
      run: (descriptor) =>
        spawnSync(
          process.execPath,
          [join(cwd, 'scripts/ci/mistakes/run.ts'), base, merged, directory],
          { cwd, env: setupEnvironment(), stdio: ['ignore', descriptor, descriptor] },
        ),
    });
    const report = concludeMistakes({
      ...comparison,
      planned,
      directory,
      problem: status === 0 ? null : `the mistake runner exited ${status}; read ${log}`,
      milliseconds: Math.round(performance.now() - started),
    });
    const path = join(directory, 'report.json');
    writeFileSync(path, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
    return {
      problem: null,
      report: path,
      cases: report.cases.map(({ id, outcome, detail }) => ({ id, outcome, detail })),
    };
  } catch (cause) {
    const problem = messageOf(cause);
    return {
      problem,
      report: null,
      cases: planned.map(({ mistake: { id } }) => ({
        id,
        outcome: 'inconclusive',
        detail: problem,
      })),
    };
  }
}
