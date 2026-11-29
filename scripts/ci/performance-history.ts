import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import { Schema } from 'effect';

const keptEntries = 365;
const shownEntries = 14;

const reportSchema = Schema.Struct({
  measuredAt: Schema.String,
  machine: Schema.Struct({ cpuModel: Schema.String, cpus: Schema.Number }),
  measurements: Schema.NonEmptyArray(
    Schema.Struct({ id: Schema.String, unit: Schema.String, median: Schema.Number }),
  ),
});

const entrySchema = Schema.Struct({
  commit: Schema.String,
  measuredAt: Schema.String,
  cpuModel: Schema.String,
  cpus: Schema.Number,
  medians: Schema.Array(
    Schema.Struct({ id: Schema.String, unit: Schema.String, median: Schema.Number }),
  ),
});

export type PerformanceHistoryEntry = typeof entrySchema.Type;

export const historyEntry = (report: unknown, commit: string): PerformanceHistoryEntry => {
  const parsed = Schema.decodeUnknownSync(reportSchema)(report);
  return {
    commit,
    measuredAt: parsed.measuredAt,
    cpuModel: parsed.machine.cpuModel,
    cpus: parsed.machine.cpus,
    medians: parsed.measurements.map(({ id, unit, median }) => ({ id, unit, median })),
  };
};

export const parseHistory = (text: string): PerformanceHistoryEntry[] =>
  text
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => Schema.decodeUnknownSync(entrySchema)(JSON.parse(line)));

export const appendedHistory = (
  history: readonly PerformanceHistoryEntry[],
  entry: PerformanceHistoryEntry,
): PerformanceHistoryEntry[] => [...history, entry].slice(-keptEntries);

export const trendTable = (history: readonly PerformanceHistoryEntry[]): string => {
  const shown = history.slice(-shownEntries).reverse();
  const columns = [...new Set(shown.flatMap((entry) => entry.medians.map(({ id }) => id)))];
  const cell = (entry: PerformanceHistoryEntry, id: string) => {
    const measured = entry.medians.find((median) => median.id === id);
    return measured === undefined ? 'none' : `${measured.median.toFixed(1)} ${measured.unit}`;
  };
  return [
    `### Median of each measurement, newest of the last ${String(shown.length)} runs first`,
    '',
    `| Measured at | Commit | CPU | ${columns.join(' | ')} |`,
    `| --- | --- | --- | ${columns.map(() => '---').join(' | ')} |`,
    ...shown.map(
      (entry) =>
        `| ${entry.measuredAt} | ${entry.commit.slice(0, 12)} | ${String(entry.cpus)} x ${entry.cpuModel} | ${columns.map((id) => cell(entry, id)).join(' | ')} |`,
    ),
    '',
  ].join('\n');
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({
    options: {
      report: { type: 'string' },
      history: { type: 'string' },
      commit: { type: 'string' },
    },
    strict: true,
  });
  const { report, history, commit } = values;
  if (report === undefined || history === undefined || commit === undefined) {
    throw new TypeError(
      'usage: performance-history.ts --report <file> --history <file> --commit <sha>',
    );
  }
  const next = appendedHistory(
    existsSync(history) ? parseHistory(readFileSync(history, 'utf8')) : [],
    historyEntry(JSON.parse(readFileSync(report, 'utf8')), commit),
  );
  writeFileSync(history, next.map((entry) => `${JSON.stringify(entry)}\n`).join(''));
  process.stdout.write(trendTable(next));
}
