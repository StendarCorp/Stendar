import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { accountProcesses } from '../src/integration/account-processes.js';
import { matching } from '../../../tests/matchers.js';

const tables: string[] = [];

const processTable = (
  processes: Readonly<Record<number, { readonly uid: string; readonly state: string }>>,
  own: { readonly options: string; readonly capabilities: string } = {
    options: 'rw',
    capabilities: '0000000000000000',
  },
): string => {
  const table = mkdtempSync(path.join(tmpdir(), 'stendar-process-table-'));
  tables.push(table);
  mkdirSync(path.join(table, 'sys'));
  mkdirSync(path.join(table, 'self'));
  writeFileSync(
    path.join(table, 'self', 'mountinfo'),
    `22 29 0:20 / /sys rw - sysfs sysfs rw,hidepid=2\n23 29 0:21 / ${table} rw,relatime - proc proc ${own.options}\n`,
  );
  writeFileSync(path.join(table, 'self', 'status'), `CapEff:\t${own.capabilities}\n`);
  for (const [pid, { uid, state }] of Object.entries(processes)) {
    mkdirSync(path.join(table, pid));
    writeFileSync(
      path.join(table, pid, 'status'),
      `Name:\tnode\nState:\t${state}\nPid:\t${pid}\nUid:\t${uid}\nGid:\t990\t990\t990\t990\n`,
    );
  }
  return table;
};

afterEach(() => {
  for (const table of tables.splice(0)) rmSync(table, { recursive: true });
});

describe('the processes of the service account', () => {
  it('are those with that user ID in any role that have not exited', () => {
    const table = processTable({
      1: { uid: '0\t0\t0\t0', state: 'S (sleeping)' },
      20: { uid: '990\t990\t990\t990', state: 'S (sleeping)' },
      21: { uid: '0\t990\t0\t0', state: 'R (running)' },
      22: { uid: '990\t990\t990\t990', state: 'Z (zombie)' },
      23: { uid: '9900\t9900\t9900\t9900', state: 'S (sleeping)' },
      24: { uid: '990\t990\t990\t990', state: 'T (stopped)' },
    });
    mkdirSync(path.join(table, '25'));

    const found = accountProcesses(990, table);

    expect(found.kind).toBe('listed');
    expect(found.kind === 'listed' && found.pids.toSorted((a, b) => a - b)).toEqual([20, 21, 24]);
  });

  it('are hidden when the table leaves out other users or cannot be read', () => {
    const partial = processTable({ 20: { uid: '0\t0\t0\t0', state: 'S (sleeping)' } });

    expect(accountProcesses(990, partial)).toEqual({
      kind: 'hidden',
      detail: matching.stringContaining('does not list every process'),
    });
    expect(accountProcesses(990, path.join(partial, 'absent'))).toEqual({
      kind: 'hidden',
      detail: matching.stringContaining('ENOENT'),
    });
  });

  it.each([
    ['rw,hidepid=2', '0000000000000000', 'hidden'],
    ['rw,hidepid=invisible', '0000000000000000', 'hidden'],
    ['rw,hidepid=2', '0000000000080000', 'listed'],
    ['rw,hidepid=0', '0000000000000000', 'listed'],
  ])('with a table mounted %s and the capabilities %s are %s', (options, capabilities, kind) => {
    const table = processTable(
      { 1: { uid: '0\t0\t0\t0', state: 'S (sleeping)' } },
      { options, capabilities },
    );

    expect(accountProcesses(990, table).kind).toBe(kind);
  });

  it('are hidden when Stendar cannot read how the table is mounted', () => {
    const table = processTable({ 1: { uid: '0\t0\t0\t0', state: 'S (sleeping)' } });
    rmSync(path.join(table, 'self', 'mountinfo'));

    expect(accountProcesses(990, table).kind).toBe('hidden');
  });
});
