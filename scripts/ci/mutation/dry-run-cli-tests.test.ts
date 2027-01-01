import { execFileSync, spawnSync } from 'node:child_process';
import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Schema } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isolatedChildEnvironment } from '../../../tests/isolated-home.js';
import { sliceSetting } from './slices.ts';

const reporter = new URL('dry-run-reporter.ts', import.meta.url).href;
const testedRoot = fileURLToPath(new URL('../../../', import.meta.url));
const program = fileURLToPath(new URL('dry-run-cli-tests.ts', import.meta.url));
const cliTests = 'interfaces/cli/tests';
const versionTest = `${cliTests}/release-version.test.ts`;
const leftOutTest = `${cliTests}/acceptance-proof.test.ts`;
const slowestTests = ['setup-ceremony', 'locked-daemon', 'consent-prompt-terminal'].map(
  (name) => `${cliTests}/${name}.test.ts`,
);

const [success, skipped] = [0, 2] as const;

const pnpmStandIn = `#!/usr/bin/env node
const { appendFileSync } = require('node:fs');
const command = process.argv.slice(2);
appendFileSync(process.env.COMMANDS, JSON.stringify(command) + '\\n');
if (command.includes('stryker')) {
  const files = command[command.indexOf('--testFiles') + 1].split(',');
  const statuses = JSON.parse(process.env.STRYKER_STATUSES);
  const tests = files.flatMap((file) =>
    (statuses[file] ?? [${String(success)}]).map((status, index) => ({ id: file + '#' + index, fileName: process.env.TESTED_ROOT + file, status })),
  );
  import(process.env.REPORTER).then(({ strykerPlugins }) => {
    strykerPlugins[0].value.onDryRunCompleted({ result: { tests } });
    process.exitCode = Number(process.env.STRYKER_EXIT);
  });
}
`;

describe('the run of the CLI tests in the mutation setup before a merge', () => {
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

  const commit = (...files: readonly string[]): string => {
    for (const file of files) {
      mkdirSync(dirname(join(repository, file)), { recursive: true });
      appendFileSync(join(repository, file), 'changed');
    }
    git('add', '--all');
    git('commit', '--quiet', '--allow-empty', '--message', 'change');
    return git('rev-parse', 'HEAD');
  };

  let base = '';

  const run = (
    input: {
      readonly base?: string;
      readonly head?: string;
      readonly shard?: string;
      readonly statuses?: Readonly<Record<string, readonly unknown[]>>;
      readonly strykerExit?: number;
    } = {},
  ) => {
    const commands = join(directory, 'commands');
    writeFileSync(commands, '');
    const { status, stdout, stderr } = spawnSync(
      process.execPath,
      [program, input.base ?? base, input.head ?? git('rev-parse', 'HEAD'), input.shard ?? '1/1'],
      {
        cwd: repository,
        encoding: 'utf8',
        env: {
          ...isolatedChildEnvironment(),
          PATH: [join(directory, 'bin'), process.env.PATH].join(delimiter),
          COMMANDS: commands,
          STRYKER_STATUSES: JSON.stringify(input.statuses ?? {}),
          REPORTER: reporter,
          TESTED_ROOT: testedRoot,
          STRYKER_EXIT: String(input.strykerExit ?? 0),
          STENDAR_MUTATION_REPORT_DIR: join(directory, 'report'),
          [sliceSetting]: 'cli-request-terms',
        },
      },
    );
    const strykerFiles = readFileSync(commands, 'utf8')
      .split('\n')
      .flatMap((line) => /"--testFiles","([^"]+)"/u.exec(line)?.[1]?.split(',') ?? []);
    return { status, stdout, stderr, strykerFiles };
  };

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'stendar-dry-run-'));
    repository = join(directory, 'repository');
    mkdirSync(repository);
    mkdirSync(join(directory, 'bin'));
    writeFileSync(join(directory, 'bin/corepack'), pnpmStandIn);
    chmodSync(join(directory, 'bin/corepack'), 0o755);
    git('init', '--quiet');
    base = commit(versionTest, leftOutTest);
    commit('control/src/changed.ts');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(directory, { recursive: true, force: true });
  });

  it('gives Stryker every CLI test file in exactly one shard, except the ones it names as left out', () => {
    const files = readdirSync(join(testedRoot, cliTests))
      .filter((name) => name.endsWith('.test.ts'))
      .map((name) => `${cliTests}/${name}`);
    commit(...files);
    const shards = ['1/3', '2/3', '3/3'].map((shard) => run({ shard }));
    const ran = shards.flatMap(({ strykerFiles }) => strykerFiles);

    expect(shards.map(({ status }) => status)).toEqual([0, 0, 0]);
    expect(new Set(ran).size).toBe(ran.length);
    expect(ran).toContain(versionTest);
    expect(ran).not.toContain(leftOutTest);
    for (const { stdout } of shards) {
      const leftOut = /^::warning::Nothing was run for (.+?)\. /mu.exec(stdout)?.[1]?.split(', ');
      expect([...ran, ...(leftOut ?? [])].toSorted()).toEqual(files.toSorted());
    }
  }, 60_000);

  it('puts the slowest test files in different shards', () => {
    const shards = ['1/3', '2/3', '3/3'].map((shard) => run({ shard }).strykerFiles);

    expect(
      shards.map((files) => files.filter((file) => slowestTests.includes(file)).length),
    ).toEqual([1, 1, 1]);
  }, 60_000);

  it('fails a shard that gets no test file', () => {
    const result = run({ shard: '1000/1000' });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Shard 1000/1000 has no test file to run');
    expect(result.strykerFiles).toEqual([]);
  }, 60_000);

  it('fails for each test file from which Stryker passed no test, and names only those', () => {
    for (const statuses of [[], [skipped, skipped]]) {
      const result = run({ statuses: { [versionTest]: statuses } });

      expect(result.status).toBe(1);
      expect(result.stderr).toContain('Stryker passed no test from these files');
      expect(result.stderr).toContain(versionTest);
      expect(result.stderr).not.toContain(slowestTests[0]);
    }
  }, 60_000);

  it('accepts a test file with a passed test beside a skipped one', () => {
    expect(run({ statuses: { [versionTest]: [skipped, success] } }).status).toBe(0);
  }, 60_000);

  it.each([undefined, 7, 'Success'])(
    'fails when Stryker reports the status %j, which does not say whether the test ran',
    (status) => {
      expect(run({ statuses: { [versionTest]: [success, status] } }).status).toBe(1);
    },
    60_000,
  );

  it.each([`${cliTests}/terms/new.test.ts`, `${cliTests}/new.spec.ts`])(
    'fails for the CLI test %s, which ordinary CI runs and no mutation run includes or leaves out by name',
    (file) => {
      commit(file);
      const result = run();

      expect(result.status).toBe(1);
      expect(result.stderr).toContain('No mutation slice includes these CLI tests');
      expect(result.stderr).toContain(file);
      expect(result.strykerFiles).toEqual([]);
    },
    60_000,
  );

  it('fails when a test fails in the Stryker run', () => {
    expect(run({ strykerExit: 1 }).status).toBe(1);
  }, 60_000);

  it('runs nothing only when every changed file is in a folder a mutation run does not copy', () => {
    const docsOnly = commit('docs/src/guide.md', 'archive/old.md');
    const onlyLeftOutFolders = run({ base: git('rev-parse', 'HEAD~1'), head: docsOnly });
    expect(onlyLeftOutFolders.status).toBe(0);
    expect(onlyLeftOutFolders.stdout).toContain('::notice::No test was run.');
    expect(onlyLeftOutFolders.strykerFiles).toEqual([]);

    for (const files of [
      ['docs/src/other.md', 'README.md'],
      ['interfaces/cli/docs/usage.md'],
      ['docs-tools/build.ts'],
      [],
    ]) {
      const head = commit(...files);
      const result = run({ base: git('rev-parse', 'HEAD~1'), head });
      expect(result.status, files.join()).toBe(0);
      expect(result.strykerFiles.length, files.join()).toBeGreaterThan(0);
    }
  }, 60_000);

  it('finds no package the CLI is built from in a folder a mutation run does not copy', async () => {
    vi.stubEnv(sliceSetting, 'cli-request-terms');
    const { default: mutationRun } = await import('./stryker.config.ts');
    const { packages } = Schema.decodeUnknownSync(
      Schema.fromJsonString(
        Schema.Struct({
          packages: Schema.Struct({ items: Schema.Array(Schema.Struct({ path: Schema.String })) }),
        }),
      ),
    )(
      execFileSync(
        'corepack',
        ['pnpm', '--silent', 'turbo', 'ls', '--filter=@stendar/cli...', '--output=json'],
        { cwd: testedRoot, encoding: 'utf8' },
      ),
    );
    const paths = packages.items.map(({ path }) => path);

    expect(paths).toContain('interfaces/cli');
    for (const pattern of mutationRun.ignorePatterns) {
      expect(pattern).toMatch(/^\/[\w./-]*\w$/u);
      expect(paths.filter((path) => `/${path}/`.startsWith(`${pattern}/`))).toEqual([]);
    }
  }, 60_000);

  it('fails when it cannot tell what changed', () => {
    for (const range of [{ base: '' }, { head: '' }, { base: '0'.repeat(40) }]) {
      const result = run(range);
      expect(result.status).toBe(1);
      expect(result.strykerFiles).toEqual([]);
    }
  }, 60_000);

  it.each(['', '0/3', '4/3', '1'])(
    'refuses the shard %j',
    (shard) => {
      expect(run({ shard }).status).toBe(1);
    },
    60_000,
  );
});
