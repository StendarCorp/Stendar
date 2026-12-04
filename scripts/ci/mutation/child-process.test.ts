import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { harnessLoadedChannel } from '../../../interfaces/cli/tests/harness-loaded.ts';
import { childPreloadUrl } from './child-coverage.ts';

const instrumentedChild = `
import { channel } from 'node:diagnostics_channel';
const namespace = (globalThis.__stryker__ ??= {});
const cover = (mutant) => {
  const coverage = (namespace.mutantCoverage ??= { static: {}, perTest: {} });
  const hits = namespace.currentTestId === undefined
    ? coverage.static
    : (coverage.perTest[namespace.currentTestId] ??= {});
  hits[mutant] = (hits[mutant] ?? 0) + 1;
};
cover('1');
channel(${JSON.stringify(harnessLoadedChannel)}).publish(undefined);
cover('2');
cover('2');
process.stdout.write(String(namespace.activeMutant));
`;

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

const coverageDirectory = (): string => {
  const directory = mkdtempSync(join(tmpdir(), 'stendar-child-coverage-'));
  directories.push(directory);
  return directory;
};

const runChild = (preload: string): string => {
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', instrumentedChild], {
    env: { PATH: process.env.PATH, NODE_OPTIONS: `--import=${preload}` },
    encoding: 'utf8',
  });
  expect(child.status).toBe(0);
  return child.stdout;
};

describe('a child process of a mutation test run', () => {
  it('runs with the mutant of the test that started it switched on', () => {
    const directory = coverageDirectory();

    const activeMutant = runChild(
      childPreloadUrl({ coverageDirectory: directory, activeMutant: '7' }),
    );

    expect({ activeMutant, reports: readdirSync(directory) }).toEqual({
      activeMutant: '7',
      reports: [],
    });
  });

  it('reports only the code it reached after its harness loaded', () => {
    const directory = coverageDirectory();

    runChild(childPreloadUrl({ coverageDirectory: directory, activeMutant: undefined }));

    expect(
      readdirSync(directory).map((report): unknown =>
        JSON.parse(readFileSync(join(directory, report), 'utf8')),
      ),
    ).toEqual([{ 2: 2 }]);
  });
});
