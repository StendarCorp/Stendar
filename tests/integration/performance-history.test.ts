import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  appendedHistory,
  historyEntry,
  parseHistory,
  trendTable,
  type PerformanceHistoryEntry,
} from '../../scripts/ci/performance-history.ts';
import { isolatedChildEnvironment } from '../isolated-home.js';

const script = resolve(process.cwd(), 'scripts/ci/performance-history.ts');
const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

const report = (measuredAt: string, readMedian: number) => ({
  revision: 'stendar-performance.v1',
  measuredAt,
  machine: { cpuModel: 'Test CPU', cpus: 4, loadAverage: [0.5, 0.4, 0.3] },
  workload: {},
  failedCalls: [],
  acceptedProposals: 1000,
  measurements: [
    { id: 'mcp-read-latency', unit: 'ms', median: readMedian, p95: 30, samples: [readMedian] },
  ],
});

const entry = (day: number): PerformanceHistoryEntry =>
  historyEntry(
    report(`2026-11-${String(day).padStart(2, '0')}T07:20:00.000Z`, day),
    `commit${day}`,
  );

describe('performance history', () => {
  it('records the commit, the time, the machine and each median of a performance report', () => {
    expect(historyEntry(report('2026-11-29T07:20:00.000Z', 17.4), 'abc123')).toEqual({
      commit: 'abc123',
      measuredAt: '2026-11-29T07:20:00.000Z',
      cpuModel: 'Test CPU',
      cpus: 4,
      medians: [{ id: 'mcp-read-latency', unit: 'ms', median: 17.4 }],
    });
  });

  it('refuses a report without measurements rather than recording an empty run', () => {
    const empty = { ...report('2026-11-29T07:20:00.000Z', 1), measurements: [] };
    expect(() => historyEntry(empty, 'abc')).toThrow();
  });

  it('keeps the newest 365 runs, oldest first', () => {
    const history = Array.from({ length: 365 }, (_, index) => ({
      ...entry(1),
      commit: `c${index}`,
    }));
    const appended = appendedHistory(history, entry(2));

    expect(appended).toHaveLength(365);
    expect(appended[0]?.commit).toBe('c1');
    expect(appended.at(-1)?.commit).toBe('commit2');
  });

  it('shows the last 14 runs newest first, one column per measurement', () => {
    const table = trendTable(Array.from({ length: 16 }, (_, index) => entry(index + 1)));
    const rows = table.split('\n').filter((line) => line.startsWith('| 2026'));

    expect(table.split('\n').slice(0, 4)).toEqual([
      '### Median of each measurement, newest of the last 14 runs first',
      '',
      '| Measured at | Commit | CPU | mcp-read-latency |',
      '| --- | --- | --- | --- |',
    ]);
    expect(rows).toHaveLength(14);
    expect(rows[0]).toBe('| 2026-11-16T07:20:00.000Z | commit16 | 4 x Test CPU | 16.0 ms |');
    expect(rows.at(-1)).toBe('| 2026-11-03T07:20:00.000Z | commit3 | 4 x Test CPU | 3.0 ms |');
  });

  it('appends the report to the history file it is given, creating the file on the first run, and prints the trend', () => {
    const directory = mkdtempSync(join(tmpdir(), 'performance-history-'));
    directories.push(directory);
    const reportPath = join(directory, 'performance.json');
    const historyPath = join(directory, 'history.jsonl');
    const run = (day: number) => {
      writeFileSync(
        reportPath,
        JSON.stringify(report(`2026-11-0${String(day)}T07:20:00.000Z`, day)),
      );
      return spawnSync(
        process.execPath,
        [script, '--report', reportPath, '--history', historyPath, '--commit', `commit${day}`],
        { encoding: 'utf8', env: { ...isolatedChildEnvironment(), PATH: process.env.PATH } },
      );
    };

    expect(run(1).status).toBe(0);
    const second = run(2);

    expect(second.status).toBe(0);
    expect(second.stdout).toContain(
      '| 2026-11-02T07:20:00.000Z | commit2 | 4 x Test CPU | 2.0 ms |',
    );
    expect(parseHistory(readFileSync(historyPath, 'utf8')).map(({ commit }) => commit)).toEqual([
      'commit1',
      'commit2',
    ]);
  });
});
