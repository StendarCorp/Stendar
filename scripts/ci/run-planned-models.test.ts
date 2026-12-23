import { execFileSync, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, assert, expect, it } from 'vitest';
import { savedJar } from '../../formal/check.ts';
import { MODELS } from '../../formal/drift.ts';
import { isolatedChildEnvironment } from '../../tests/isolated-home.ts';
import { matching } from '../../tests/matchers.ts';

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

function repository() {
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
  const commit = (message: string) => {
    git('add', 'formal');
    git('commit', '-qm', message);
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q');
  return { dir, git, commit };
}

function fixture(proposedConfig = 'new-configuration') {
  const { dir, git, commit } = repository();
  const write = (name: string, text: string) => {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  };
  const callerRepo = join(dir, 'caller.git');
  git('init', '-q', '--bare', callerRepo);
  write('fixture.jar', 'selected tool');
  const target = MODELS.find(({ model }) => model === 'formal/Pairing.tla');
  assert(target);
  const configurations = [...target.configurations, proposedConfig];
  const money = MODELS.find(({ model }) => model === 'formal/MoneyActions.tla');
  assert(money);
  write(money.model, 'money model');
  for (const cfg of money.configurations)
    write('formal/configs/' + cfg + '.cfg', 'money configuration');
  for (const name of [
    'generate.ts',
    'traces.json',
    'replay.cfg',
    'interrupted.cfg',
    'interrupted.json',
  ])
    write('formal/conformance/' + name, '');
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
        const owner = MODELS.find(({configurations})=>configurations.includes(name));
        if (owner?.model === 'formal/MoneyActions.tla') continue;
        if (!MODELS.some(({ model, configurations }) => model === 'formal/Pairing.tla' && configurations.includes(name))) throw new Error('incorrect specification for ' + name);
        const contents = readFileSync(new URL('configs/' + name + '.cfg', import.meta.url), 'utf8');
        if (contents.startsWith('violated:') && owner.violations?.[name] !== contents.slice(9)) throw new Error('wrong expected violation');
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
    writeFileSync(plan, JSON.stringify({ version: 2, base, head: revision, checks, models }));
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
  const register = (violations: Record<string, string>) => {
    write(
      'formal/models.json',
      JSON.stringify([
        { ...target, configurations, violations: { ...target.violations, ...violations } },
      ]),
    );
    return commit('register expectations');
  };
  const verify = (revision = head) =>
    run(
      ['model:Pairing.tla', 'model:MoneyActions.tla', 'model-conformance'],
      ['Pairing.tla', 'MoneyActions.tla'],
      revision,
    );
  return { configurations, proposedConfig, commit, run, write, register, verify };
}

it('requires the protected model driver to accept the newly registered proposed configuration', () => {
  const { configurations, verify } = fixture();
  const result = verify();
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout.split('\n')).toEqual(
    matching.arrayContaining(configurations.map((name) => 'checked configuration ' + name)),
  );
});

it('fails the planned check when the protected driver rejects a proposed configuration', () => {
  const { proposedConfig, write, verify, commit } = fixture();
  write(`formal/configs/${proposedConfig}.cfg`, 'reject');
  const result = verify(commit('rejected configuration'));
  expect(result.stderr).toContain('rejected configuration ' + proposedConfig);
  expect(result.status).not.toBe(0);
});

it('rejects a model list that disagrees with the selected checks', () => {
  const { run } = fixture();
  expect(run([], ['Pairing.tla']).status).not.toBe(0);
});

it('rejects an internally consistent plan that omits the changed specification', () => {
  const { run } = fixture();
  const result = run(['model:MoneyActions.tla', 'model-conformance'], ['MoneyActions.tla']);
  expect(result.stderr).toContain('Missing required model: Pairing.tla');
  expect(result.status).not.toBe(0);
});

it('accepts a proposed counterexample only for its declared invariant', () => {
  const { proposedConfig, write, register, verify } = fixture('repro-new-configuration');
  const missing = verify();
  expect(missing.status).not.toBe(0);
  expect(missing.stderr).toContain('Missing expected violation for ' + proposedConfig);
  write(`formal/configs/${proposedConfig}.cfg`, 'violated:GuessesWithinAttempts');
  const expected = verify(register({ [proposedConfig]: 'GuessesWithinAttempts' }));
  expect(expected.status, expected.stderr).toBe(0);
  const wrong = verify(register({ [proposedConfig]: 'AnotherInvariant' }));
  expect(wrong.stderr).toContain('wrong expected violation');
  expect(wrong.status).not.toBe(0);
});

it('refuses to change a protected expectation while adding a configuration', () => {
  const { register, verify } = fixture();
  const result = verify(register({ 'repro-pairing-phone-count': 'OtherInvariant' }));
  expect(result.stderr).toContain('Changed protected expectation');
  expect(result.status).not.toBe(0);
});

it('runs the real driver on the real model and accepts only the committed conformance traces', () => {
  const { dir, commit } = repository();
  for (const path of [
    'formal',
    'scripts/ci/run-planned-models.ts',
    'scripts/ci/review-git.ts',
    'scripts/security/pinned-file.sh',
  ])
    cpSync(resolve(path), join(dir, path), { recursive: true });
  symlinkSync(resolve('node_modules'), join(dir, 'node_modules'));
  const jar = savedJar();
  mkdirSync(join(dir, '.git/tools'));
  copyFileSync(jar, join(dir, '.git/tools', basename(jar)));
  const money = MODELS.find(({ model }) => model === 'formal/MoneyActions.tla');
  const invariant = money?.violations['repro-weak-close'];
  assert(money !== undefined && invariant !== undefined);
  const quick = {
    ...money,
    configurations: ['one-plan', 'repro-weak-close'],
    violations: { 'repro-weak-close': invariant },
  };
  rmSync(join(dir, 'formal/configs'), { recursive: true });
  for (const name of quick.configurations)
    cpSync(resolve(`formal/configs/${name}.cfg`), join(dir, `formal/configs/${name}.cfg`));
  writeFileSync(join(dir, 'formal/models.json'), JSON.stringify([quick]));
  const base = commit('protected driver');
  const verify = (head: string) => {
    const plan = join(dir, 'plan.json');
    const checks = ['model:MoneyActions.tla', 'model-conformance'];
    writeFileSync(
      plan,
      JSON.stringify({ version: 2, base, head, checks, models: ['MoneyActions.tla'] }),
    );
    return spawnSync(process.execPath, ['scripts/ci/run-planned-models.ts', base, head, plan], {
      cwd: dir,
      encoding: 'utf8',
      env: {
        ...isolatedChildEnvironment(),
        PATH: process.env.PATH,
      },
    });
  };
  writeFileSync(join(dir, 'formal/README.md'), 'a change under formal');

  const accepted = verify(commit('unchanged model'));

  expect(accepted.status, accepted.stderr).toBe(0);
  expect(accepted.stdout).toMatch(/^ok {3}one-plan .*\nok {3}repro-weak-close /u);
  expect(accepted.stdout).toContain('conformance traces are current');

  const traces = join(dir, 'formal/conformance/traces.json');
  writeFileSync(traces, readFileSync(traces, 'utf8').replace('"scheduled"', '"submitted"'));
  const refused = verify(commit('altered trace'));

  expect(refused.status).not.toBe(0);
  expect(refused.stderr).toContain('formal/conformance/traces.json is out of date');
}, 180_000);
