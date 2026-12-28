import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isolatedChildEnvironment } from '../../../tests/isolated-home.js';
import { sliceSetting } from './slices.ts';

const program = fileURLToPath(new URL('dry-run-changed-tests.ts', import.meta.url));
const versionTest = 'interfaces/cli/tests/release-version.test.ts';
const termsTest = 'interfaces/cli/tests/proposal-terms.test.ts';
const leftOutTest = 'interfaces/cli/tests/acceptance-proof.test.ts';

const pnpmStandIn = `#!/usr/bin/env node
const { appendFileSync, mkdirSync, writeFileSync } = require('node:fs');
const command = process.argv.slice(2);
appendFileSync(process.env.COMMANDS, JSON.stringify(command) + '\\n');
if (command.includes('stryker')) {
  const ran = process.env.STRYKER_RAN.split(',').filter(Boolean);
  mkdirSync(process.env.STENDAR_MUTATION_REPORT_DIR, { recursive: true });
  writeFileSync(
    process.env.STENDAR_MUTATION_REPORT_DIR + '/dry-run.json',
    JSON.stringify({ testFiles: Object.fromEntries(ran.map((file) => [file, { tests: [{ id: '1' }] }])) }),
  );
  process.exitCode = Number(process.env.STRYKER_EXIT);
}
`;

describe('the pull request run of changed CLI tests in the mutation setup', () => {
  let directory = '';
  let repository = '';

  const git = (...command: readonly string[]): string =>
    execFileSync(
      'git',
      ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', ...command],
      {
        cwd: repository,
        encoding: 'utf8',
        env: { ...isolatedChildEnvironment(), PATH: process.env.PATH },
      },
    ).trim();

  const commit = (files: Readonly<Record<string, string>>): string => {
    for (const [file, content] of Object.entries(files)) {
      mkdirSync(dirname(join(repository, file)), { recursive: true });
      writeFileSync(join(repository, file), content);
    }
    git('add', '--all');
    git('commit', '--quiet', '--message', 'change');
    return git('rev-parse', 'HEAD');
  };

  const run = (input: {
    readonly base: string;
    readonly head: string;
    readonly shard?: string;
    readonly ran?: readonly string[];
    readonly strykerExit?: number;
  }) => {
    const commands = join(directory, 'commands');
    writeFileSync(commands, '');
    const { status, stdout, stderr } = spawnSync(
      process.execPath,
      [program, input.base, input.head, input.shard ?? '1/1'],
      {
        cwd: repository,
        encoding: 'utf8',
        env: {
          ...isolatedChildEnvironment(),
          PATH: [join(directory, 'bin'), process.env.PATH].join(delimiter),
          COMMANDS: commands,
          STRYKER_RAN: (input.ran ?? []).join(','),
          STRYKER_EXIT: String(input.strykerExit ?? 0),
          STENDAR_MUTATION_REPORT_DIR: join(directory, 'report'),
          [sliceSetting]: 'cli-request-terms',
        },
      },
    );
    const strykerRuns = readFileSync(commands, 'utf8')
      .split('\n')
      .filter((line) => line.includes('stryker'));
    return { status, stdout, stderr, strykerRuns };
  };

  let base = '';

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'stendar-dry-run-'));
    repository = join(directory, 'repository');
    mkdirSync(repository);
    mkdirSync(join(directory, 'bin'));
    writeFileSync(join(directory, 'bin/corepack'), pnpmStandIn);
    chmodSync(join(directory, 'bin/corepack'), 0o755);
    git('init', '--quiet');
    base = commit({ [versionTest]: 'before', [termsTest]: 'before' });
  });

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  it('runs each changed test through Stryker in exactly one shard', () => {
    const head = commit({ [versionTest]: 'after', [termsTest]: 'after' });
    const ran = [versionTest, termsTest];
    const shards = ['1/2', '2/2'].map((shard) => run({ base, head, shard, ran }));

    expect(shards.map(({ status }) => status)).toEqual([0, 0]);
    expect(shards.map(({ strykerRuns }) => strykerRuns.length)).toEqual([1, 1]);
    expect(shards[0]?.strykerRuns[0]).toContain(`"--testFiles","${termsTest}"]`);
    expect(shards[1]?.strykerRuns[0]).toContain(`"--testFiles","${versionTest}"]`);
  }, 60_000);

  it('fails when Stryker succeeds without running a changed test', () => {
    const head = commit({ [versionTest]: 'after' });
    const result = run({ base, head, ran: [termsTest] });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`Stryker ran no test from these files`);
    expect(result.stderr).toContain(versionTest);
  }, 60_000);

  it('fails when a changed test fails in the Stryker run', () => {
    const head = commit({ [versionTest]: 'after' });
    expect(run({ base, head, ran: [versionTest], strykerExit: 1 }).status).toBe(1);
  }, 60_000);

  it('starts no Stryker run for a change that affects no test of the slice', () => {
    const head = commit({ 'README.md': 'after' });
    const result = run({ base, head });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('This change affects 0 test files');
    expect(result.stdout).not.toContain('::warning::');
    expect(result.strykerRuns).toEqual([]);
  }, 60_000);

  it('warns that it ran nothing for a changed test every mutation run leaves out, and still runs the others', () => {
    const only = commit({ [leftOutTest]: 'after' });
    const alone = run({ base, head: only });
    expect(alone.status).toBe(0);
    expect(alone.stdout).toContain(`::warning::Nothing was run for ${leftOutTest}.`);
    expect(alone.strykerRuns).toEqual([]);

    const both = run({ base, head: commit({ [versionTest]: 'after' }), ran: [versionTest] });
    expect(both.status).toBe(0);
    expect(both.stdout).toContain(`::warning::Nothing was run for ${leftOutTest}.`);
    expect(both.strykerRuns).toHaveLength(1);
    expect(both.strykerRuns[0]).toContain(`"--testFiles","${versionTest}"]`);
  }, 60_000);

  it('fails when the affected tests cannot be determined', () => {
    const head = commit({ 'interfaces/cli/tests/unnamed.json': '{}' });
    const unnamed = run({ base, head });
    expect(unnamed.status).toBe(1);
    expect(unnamed.stderr).toContain('Cannot determine which tests');

    for (const range of [
      { base: '', head },
      { base, head: '' },
      { base: '0'.repeat(40), head },
    ]) {
      expect(run(range).status).toBe(1);
    }
  }, 60_000);

  it.each(['', '0/3', '4/3', '1'])(
    'refuses the shard %j',
    (shard) => {
      expect(run({ base, head: base, shard }).status).toBe(1);
    },
    60_000,
  );
});
