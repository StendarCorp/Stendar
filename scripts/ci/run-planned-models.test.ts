import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { MODELS } from '../../formal/drift.ts';

it('runs the protected model driver with every selected configuration against the exact proposed specification', () => {
  const dir = mkdtempSync(join(tmpdir(), 'planned-model-fixture-'));
  try {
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
        { cwd: dir, encoding: 'utf8' },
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
    const target = MODELS[1];
    write(target.model, 'old specification');
    for (const cfg of target.configurations)
      write('formal/configs/' + cfg + '.cfg', 'candidate configuration');
    write('formal/drift.ts', 'export {};');
    write(
      'formal/check.ts',
      `
      import { readFileSync } from 'node:fs';
      if (readFileSync(new URL('Pairing.tla',import.meta.url),'utf8') !== 'new specification') throw new Error("incorrect model");
      if (JSON.stringify(process.argv.slice(2)) !== ${JSON.stringify(JSON.stringify(target.configurations))}) throw new Error("incorrect configurations");
      console.log('checked protected configurations');
    `,
    );
    const base = commit('approved driver');
    write(target.model, 'new specification');
    write('formal/check.ts', 'throw new Error("proposed driver executed");');
    const head = commit('new specification');
    const plan = join(dir, 'plan.json');
    const run = (checks: readonly string[], models: readonly string[]) => {
      writeFileSync(plan, JSON.stringify({ version: 1, base, head, checks, models }));
      return spawnSync(
        process.execPath,
        [resolve('scripts/ci/run-planned-models.ts'), base, head, plan],
        { cwd: dir, encoding: 'utf8' },
      );
    };
    const result = run(['model:Pairing.tla'], ['Pairing.tla']);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('checked protected configurations');
    expect(run([], ['Pairing.tla']).status).not.toBe(0);
    expect(run(['model:MoneyActions.tla'], ['MoneyActions.tla']).status).not.toBe(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
