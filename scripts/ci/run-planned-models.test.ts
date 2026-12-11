import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, assert, expect, it } from 'vitest';
import { MODELS } from '../../formal/drift.ts';
import { isolatedChildEnvironment } from '../../tests/isolated-home.ts';
import { matching } from '../../tests/matchers.ts';

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'planned-model-fixture-'));
  directories.push(dir);
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      [
        '-c',
        'user.email=ci@localhost',
        '-c',
        'user.name=CI',
        '-c',
        'commit.gpgSign=false',
        ...args,
      ],
      {
        cwd: dir,
        encoding: 'utf8',
        env: { ...isolatedChildEnvironment(), PATH: process.env.PATH },
      },
    ).trim();
  const write = (name: string, text: string) => {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  };
  const commit = (message: string) => {
    git('add', 'formal');
    git('commit', '-qm', message);
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q');
  const callerRepo = join(dir, 'caller.git');
  git('init', '-q', '--bare', callerRepo);
  write('fixture.jar', 'selected tool');
  const target = MODELS.find(({ model }) => model === 'formal/Pairing.tla');
  assert(target);
  const proposedConfig = 'new-configuration';
  const configurations = [...target.configurations, proposedConfig];
  write(target.model, 'old specification');
  for (const cfg of target.configurations)
    write('formal/configs/' + cfg + '.cfg', 'candidate configuration');
  write(
    'formal/drift.ts',
    `export { default as MODELS } from './models.json' with { type: 'json' };`,
  );
  write(
    'formal/check.ts',
    `
      import { readFileSync } from 'node:fs';
      import { MODELS } from './drift.ts';
      if (process.env.REVIEW_FIXTURE_LABEL !== undefined) throw new Error("inherited caller setting");
      if (readFileSync(process.env.STENDAR_TLA2TOOLS_JAR, 'utf8') !== 'selected tool') throw new Error("incorrect tool");
      if (readFileSync(new URL('Pairing.tla',import.meta.url),'utf8') !== 'new specification') throw new Error("incorrect model");
      for (const name of process.argv.slice(2)) {
        if (!MODELS.some(({ model, configurations }) => model === 'formal/Pairing.tla' && configurations.includes(name))) throw new Error('incorrect specification for ' + name);
        const contents = readFileSync(new URL('configs/' + name + '.cfg', import.meta.url), 'utf8');
        if (contents === 'reject') throw new Error('rejected configuration ' + name);
        console.log('checked configuration ' + name);
      }
    `,
  );
  const base = commit('approved driver');
  write(target.model, 'new specification');
  write('formal/models.json', JSON.stringify([{ ...target, configurations }]));
  write(`formal/configs/${proposedConfig}.cfg`, 'accept');
  write('formal/check.ts', 'throw new Error("proposed driver executed");');
  const head = commit('new specification');
  const plan = join(dir, 'plan.json');
  const run = (checks: readonly string[], models: readonly string[], revision = head) => {
    writeFileSync(plan, JSON.stringify({ version: 1, base, head: revision, checks, models }));
    return spawnSync(
      process.execPath,
      [resolve('scripts/ci/run-planned-models.ts'), base, revision, plan],
      {
        cwd: dir,
        encoding: 'utf8',
        env: {
          ...isolatedChildEnvironment(),
          PATH: process.env.PATH,
          GIT_DIR: callerRepo,
          REVIEW_FIXTURE_LABEL: 'model runner',
          STENDAR_TLA2TOOLS_JAR: join(dir, 'fixture.jar'),
        },
      },
    );
  };
  return { configurations, proposedConfig, commit, run, write };
}

it('requires the protected model driver to accept the newly registered proposed configuration', () => {
  const { configurations, run } = fixture();
  const result = run(['model:Pairing.tla'], ['Pairing.tla']);
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout.split('\n')).toEqual(
    matching.arrayContaining(configurations.map((name) => 'checked configuration ' + name)),
  );
});

it('fails the planned check when the protected driver rejects a proposed configuration', () => {
  const { proposedConfig, write, run, commit } = fixture();
  write(`formal/configs/${proposedConfig}.cfg`, 'reject');
  const result = run(['model:Pairing.tla'], ['Pairing.tla'], commit('rejected configuration'));
  expect(result.stderr).toContain('rejected configuration ' + proposedConfig);
  expect(result.status).not.toBe(0);
});

it('rejects a model list that disagrees with the selected checks', () => {
  const { run } = fixture();
  expect(run([], ['Pairing.tla']).status).not.toBe(0);
});

it('rejects a model plan that omits the changed specification', () => {
  const { run } = fixture();
  expect(run(['model:MoneyActions.tla'], ['MoneyActions.tla']).status).not.toBe(0);
});
