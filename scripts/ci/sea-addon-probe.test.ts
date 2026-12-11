import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import { matching } from '../../tests/matchers.js';
import { buildSeaAddonProbe, parseProbeReport, runSeaAddonProbe } from './sea-addon-probe.ts';

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

const expected = { platform: 'linux', arch: 'x64', node: 'v26.14.0' };

const report = (fields: Readonly<Record<string, unknown>>): string =>
  JSON.stringify({
    ...expected,
    sea: true,
    addon: '/release/lib/better_sqlite3.node',
    row: { value: 'stored', sqlite: '3.53.4' },
    ...fields,
  });

describe('the single-executable SQLite probe', () => {
  const directories: string[] = [];

  afterEach(() => {
    for (const directory of directories.splice(0)) {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('builds a single executable the way the release does that loads the SQLite module from lib beside its bin folder and reads back the row it wrote', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'stendar-sea-probe-test-'));
    directories.push(directory);

    const program = await buildSeaAddonProbe({ repositoryRoot, directory });
    const result = runSeaAddonProbe(program);

    expect(result).toEqual({
      platform: process.platform,
      arch: process.arch,
      node: process.version,
      sqlite: matching.stringMatching(/^3\.[0-9]+\.[0-9]+$/u),
      addon: join(directory, 'lib', 'better_sqlite3.node'),
    });
  }, 120_000);

  it.each([
    {
      name: 'ran as plain Node rather than as a single executable',
      stdout: report({ sea: false }),
      refusal: 'not as a single executable',
    },
    {
      name: 'read back a value other than the one it stored',
      stdout: report({ row: { value: 'other', sqlite: '3.53.4' } }),
      refusal: 'not the stored it wrote',
    },
    {
      name: 'ran on another platform than the one that built it',
      stdout: report({ platform: 'darwin' }),
      refusal: 'platform darwin, not the linux',
    },
  ])('refuses a report from a program that $name', ({ stdout, refusal }) => {
    expect(() => parseProbeReport({ stdout, stored: 'stored', expected })).toThrow(refusal);
  });
});
