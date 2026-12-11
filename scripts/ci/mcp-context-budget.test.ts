import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { BUDGET_PATH, budgetVerdict, parseContextBudget } from './mcp-context-budget.ts';
import { isolatedChildEnvironment } from '../../tests/isolated-home.ts';
import { matching } from '../../tests/matchers.js';

const script = resolve(import.meta.dirname, 'mcp-context-budget.ts');
const repositories: string[] = [];

afterEach(() => {
  for (const repository of repositories.splice(0))
    rmSync(repository, { recursive: true, force: true });
});

const repository = () => {
  const root = mkdtempSync(join(tmpdir(), 'mcp-context-budget-'));
  repositories.push(root);
  const git = (...args: string[]) => {
    const run = spawnSync(
      'git',
      ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', ...args],
      { cwd: root, encoding: 'utf8' },
    );
    if (run.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${run.stderr}`);
    return run.stdout.trim();
  };
  const commit = (files: Readonly<Record<string, string>>, message: string) => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    git('add', '--all');
    git('commit', '--quiet', '--allow-empty', '-m', message);
    return git('rev-parse', 'HEAD');
  };
  const budget = (toolListBytes: number) =>
    `${JSON.stringify({ toolListBytes, instructionsBytes: 300 })}\n`;
  const check = (base: string, head: string, event = 'pull_request') =>
    spawnSync(process.execPath, [script, base, head], {
      cwd: root,
      encoding: 'utf8',
      env: { ...isolatedChildEnvironment(), PATH: process.env.PATH, GITHUB_EVENT_NAME: event },
    });
  git('init', '--quiet', '--initial-branch=main');
  return { git, commit, budget, check };
};

describe('the MCP context budget check', () => {
  it('refuses a budget number that rose above the base, naming the file, the number and the trailer that records why', () => {
    const verdict = budgetVerdict({
      base: { toolListBytes: 1000, instructionsBytes: 300 },
      head: { toolListBytes: 1024, instructionsBytes: 300 },
      commitMessages: ['feat(mcp): explain the query tool at length'],
    });

    expect(verdict.passed).toBe(false);
    expect(verdict.text).toContain(`${BUDGET_PATH} grew against the base:`);
    expect(verdict.text).toContain('toolListBytes: 1000 -> 1024');
    expect(verdict.text).not.toContain('instructionsBytes');
    expect(verdict.text).toContain('Context-Budget-Raised: <reason>');
  });

  it('counts a measurement that the base does not record as growth', () => {
    expect(
      budgetVerdict({
        base: { toolListBytes: 1000 },
        head: { toolListBytes: 1000, instructionsBytes: 300 },
        commitMessages: ['feat(mcp): add server instructions'],
      }),
    ).toEqual({ passed: false, text: matching.stringContaining('instructionsBytes: none -> 300') });
  });

  it('accepts numbers that stayed the same or fell', () => {
    expect(
      budgetVerdict({
        base: { toolListBytes: 1000, instructionsBytes: 300 },
        head: { toolListBytes: 900, instructionsBytes: 300 },
        commitMessages: ['fix(mcp): shorten the query tool description'],
      }).passed,
    ).toBe(true);
  });

  it('counts new keys that share names with Object.prototype as growth', () => {
    const verdict = budgetVerdict({
      base: { existing: 0 },
      head: parseContextBudget('{"existing":0,"__proto__":0,"constructor":1,"toString":2}'),
      commitMessages: [],
    });

    expect(verdict.passed).toBe(false);
    expect(verdict.text).toContain('__proto__: none -> 0');
    expect(verdict.text).toContain('constructor: none -> 1');
    expect(verdict.text).toContain('toString: none -> 2');
  });

  it('accepts a raised number when a commit gives the reason in a Context-Budget-Raised trailer, and repeats the reason', () => {
    expect(
      budgetVerdict({
        base: { toolListBytes: 1000, instructionsBytes: 300 },
        head: { toolListBytes: 1024, instructionsBytes: 300 },
        commitMessages: [
          'feat(mcp): add a tool',
          'chore(deps): update zod\n\nContext-Budget-Raised: zod 4.2 writes a longer schema header',
        ],
      }),
    ).toEqual({
      passed: true,
      text: matching.stringContaining(
        '  Context-Budget-Raised: zod 4.2 writes a longer schema header',
      ),
    });
  });

  it('finds the trailer inside a merge queue squash message, where a later commit body follows it', () => {
    expect(
      budgetVerdict({
        base: { toolListBytes: 1000 },
        head: { toolListBytes: 1024 },
        queuedSquash: true,
        commitMessages: [
          [
            'feat(mcp): add a tool',
            '',
            '* feat(mcp): add a tool',
            '',
            'Context-Budget-Raised: the new tool needs its own schema',
            '',
            '* test(mcp): cover the new tool',
          ].join('\n'),
        ],
      }).passed,
    ).toBe(true);
  });

  it('refuses a Context-Budget-Raised trailer that gives no reason', () => {
    expect(
      budgetVerdict({
        base: { toolListBytes: 1000 },
        head: { toolListBytes: 1024 },
        commitMessages: ['feat(mcp): add a tool\n\nContext-Budget-Raised:  '],
      }).passed,
    ).toBe(false);
  });

  it('refuses a budget file that is not an object of whole byte counts', () => {
    const texts = [
      'not json',
      '[]',
      '{"toolListBytes": -1}',
      '{"toolListBytes": 1.5}',
      '{"a": "1"}',
      '{}',
    ];
    const refusal = (text: string) => {
      try {
        return { accepted: parseContextBudget(text) };
      } catch (error) {
        return error instanceof TypeError ? error.message : error;
      }
    };

    expect(texts.map(refusal)).toEqual(
      texts.map(() => `${BUDGET_PATH} must be a JSON object of whole byte counts`),
    );
  });

  it('fails from the command line when a pull request raises the tool list number', () => {
    const { commit, budget, check } = repository();
    const base = commit({ [BUDGET_PATH]: budget(1000) }, 'chore: base');
    const head = commit({ [BUDGET_PATH]: budget(1100) }, 'feat(mcp): longer descriptions');

    const run = check(base, head);

    expect([run.status, run.stderr]).toEqual([
      1,
      matching.stringContaining('toolListBytes: 1000 -> 1100'),
    ]);
  });

  it('accepts each queued growth only with its own structured reason', () => {
    const { commit, budget, check } = repository();
    const base = commit({ [BUDGET_PATH]: budget(1000) }, 'chore: base');
    const first = commit(
      { [BUDGET_PATH]: budget(1010) },
      'feat: docs (#1)\n\nContext-Budget-Raised: tool help\n\nCo-authored-by: Contributor <contributor@example.com>',
    );
    expect(check(base, first, 'merge_group').status).toBe(0);
    const unwaived = commit({ [BUDGET_PATH]: budget(1050) }, 'feat: more tools (#2)');
    expect(check(base, unwaived, 'merge_group').status).toBe(1);
    const later = commit(
      { [BUDGET_PATH]: budget(1060) },
      'feat: other (#3)\n\nContext-Budget-Raised: more commands',
    );
    expect(check(first, later, 'merge_group').status).toBe(1);
  });

  it.each(['Update foo.ts', 'fixup! fix: adjust help', 'Fix: adjust help', 'feat(a b): more help'])(
    'reports an unreadable squash subject on the waiver-dependent PR: %s',
    (subject) => {
      const { commit, budget, check } = repository();
      const base = commit({ [BUDGET_PATH]: budget(1000) }, 'chore: base');
      commit(
        { [BUDGET_PATH]: budget(1020) },
        'feat: add tool\n\nContext-Budget-Raised: new schema',
      );
      const head = commit({}, subject);
      const pr = check(base, head);
      expect(pr.status).toBe(1);
      expect(pr.stderr).toContain('merge queue');
      expect(pr.stderr).toContain('Context-Budget-Raised');
      expect(pr.stderr).toContain(subject);
    },
  );

  it.each([
    'Co-authored-by: Contributor <contributor@example.com>',
    '---------\n\nCo-authored-by: Contributor <contributor@example.com>',
    '* fix: illustrative body bullet',
  ])(
    'explains why the merge queue could misread an authored paragraph ending in %s',
    (paragraph) => {
      const { commit, budget, check } = repository();
      const base = commit({ [BUDGET_PATH]: budget(1000) }, 'chore: base');
      const head = commit(
        { [BUDGET_PATH]: budget(1020) },
        'feat: add tool\n\nContext-Budget-Raised: sample reason\n\n' + paragraph,
      );
      const pr = check(base, head);
      expect(pr.status).toBe(1);
      expect(pr.stderr).toContain('merge queue');
      expect(pr.stderr).toContain('Context-Budget-Raised');
    },
  );

  it('preserves a native waiver when GitHub moves its adjacent co-author into a separate footer', () => {
    const { git, commit, budget, check } = repository();
    const base = commit({ [BUDGET_PATH]: budget(1000) }, 'chore: base');
    const reason =
      'Context-Budget-Raised: two sentences that point agents to the quote read, 416 bytes';
    const coauthor = 'Co-authored-by: Contributor <contributor@example.com>';
    const head = commit(
      { [BUDGET_PATH]: budget(1416) },
      'fix(mcp): explain quote read\n\n' + reason + '\n' + coauthor,
    );
    const pr = check(base, head);
    expect(pr.status).toBe(0);
    expect(pr.stdout).toContain(reason);
    git('checkout', '--quiet', '--detach', base);
    const squash = commit(
      { [BUDGET_PATH]: budget(1416) },
      'fix(mcp): explain quote read (#183)\n\n' + reason + '\n\n' + coauthor,
    );
    const queue = check(base, squash, 'merge_group');
    expect(queue.status).toBe(0);
    expect(queue.stdout).toContain(reason);
  });

  it('ignores a waiver in the PR title preamble before the first squash constituent', () => {
    const { commit, budget, check } = repository();
    const base = commit({ [BUDGET_PATH]: budget(1000) }, 'chore: base');
    const head = commit(
      { [BUDGET_PATH]: budget(1020) },
      'feat: docs (#1)\n\nContext-Budget-Raised: quoted example\n\n* docs: update guide',
    );
    expect(check(base, head, 'merge_group').status).toBe(1);
  });

  it('does not read a prior commit subject as a budget waiver', () => {
    const { commit, budget, check } = repository();
    const base = commit({ [BUDGET_PATH]: budget(1000) }, 'chore: base');
    commit({}, 'Context-Budget-Raised: a subject is not a trailer');
    const head = commit({ [BUDGET_PATH]: budget(1020) }, 'feat: longer instructions');
    expect(check(base, head).status).toBe(1);
  });

  it('honors the same spaced trailer as Git in ordinary commits and squash constituents', () => {
    const { commit, git, budget, check } = repository();
    const base = commit({ [BUDGET_PATH]: budget(1000) }, 'chore: base');
    const reason = 'wider tool schema';
    const message = 'feat: more tools\n\nContext-Budget-Raised \t: ' + reason;
    const head = commit({ [BUDGET_PATH]: budget(1010) }, message);
    expect(
      git('show', '-s', '--format=%(trailers:key=Context-Budget-Raised,valueonly)', head),
    ).toBe(reason);
    const pullRequest = check(base, head);
    expect([pullRequest.status, pullRequest.stdout]).toEqual([
      0,
      matching.stringContaining(reason),
    ]);
    git('checkout', '--quiet', '--detach', base);
    const squash = commit(
      { [BUDGET_PATH]: budget(1010) },
      'feat: more tools (#1)\n\n* ' + message + '\n\n* docs: update guide',
    );
    const queue = check(base, squash, 'merge_group');
    expect([queue.status, queue.stdout]).toEqual([0, matching.stringContaining(reason)]);
  });

  it.each(['pull_request', 'merge_group'])(
    'rejects an illustrative budget waiver on %s',
    (event) => {
      const { commit, budget, check } = repository();
      const base = commit({ [BUDGET_PATH]: budget(1000) }, 'chore: base');
      const head = commit(
        { [BUDGET_PATH]: budget(1050) },
        'feat: docs (#1)\n\nExample from a guide\n\nContext-Budget-Raised: sample only\n\nThe budget still needs justification.',
      );
      expect(check(base, head, event).status).toBe(1);
    },
  );

  it('passes a pull request that left the budget alone while the base lowered it after the branch point', () => {
    const { git, commit, budget, check } = repository();
    commit({ [BUDGET_PATH]: budget(1000) }, 'chore: branch point');
    git('checkout', '--quiet', '-b', 'change');
    const head = commit({ 'README.md': 'unrelated\n' }, 'docs: unrelated change');
    git('checkout', '--quiet', 'main');
    const base = commit({ [BUDGET_PATH]: budget(900) }, 'fix(mcp): shorter descriptions');

    const run = check(base, head);

    expect([run.status, run.stderr]).toEqual([0, '']);
  });

  it('requires the original names on the command line even when a commit explains growth', () => {
    const { commit, check } = repository();
    const base = commit(
      { [BUDGET_PATH]: '{"renamed":0,"__proto__":1,"constructor":2,"kept":1}' },
      'chore: base',
    );
    const head = commit(
      { [BUDGET_PATH]: '{"newName":0,"kept":2}' },
      'feat: revise measurements\n\nContext-Budget-Raised: expanded the tool list',
    );

    const run = check(base, head);

    expect(run.status).toBe(1);
    expect(run.stderr).toContain(BUDGET_PATH);
    expect(run.stderr).toContain('renamed');
    expect(run.stderr).toContain('__proto__');
    expect(run.stderr).toContain('constructor');
    expect(run.stderr).toMatch(/restore/iu);
  });

  it('names every missing measurement when the head budget is empty', () => {
    const { commit, check } = repository();
    const base = commit({ [BUDGET_PATH]: '{"a":0,"b":1}' }, 'chore: base');
    const head = commit({ [BUDGET_PATH]: '{}' }, 'chore: empty budget');

    const run = check(base, head);

    expect(run.status).toBe(1);
    expect(run.stderr).toContain('"a"');
    expect(run.stderr).toContain('"b"');
    expect(run.stderr).toMatch(/restore/iu);
  });

  it('ignores a reason given by a base commit that the change merged in', () => {
    const { git, commit, budget, check } = repository();
    const base = commit({ [BUDGET_PATH]: budget(1000) }, 'chore: branch point');
    git('checkout', '--quiet', '-b', 'change');
    commit({ [BUDGET_PATH]: budget(1200) }, 'feat(mcp): longer descriptions');
    git('checkout', '--quiet', 'main');
    commit(
      { [BUDGET_PATH]: budget(1050) },
      'feat(mcp): explain plans\n\nContext-Budget-Raised: the plan tool needs the extra sentence',
    );
    git('checkout', '--quiet', 'change');
    git('merge', '--quiet', '-X', 'ours', '-m', 'Merge main', 'main');
    const head = git('rev-parse', 'HEAD');

    const run = check(base, head);

    expect([run.status, run.stderr]).toEqual([
      1,
      matching.stringContaining('toolListBytes: 1000 -> 1200'),
    ]);
  });

  it('passes from the command line when the base has no budget file yet', () => {
    const { commit, budget, check } = repository();
    const base = commit({ 'README.md': 'start\n' }, 'chore: base');
    const head = commit({ [BUDGET_PATH]: budget(1000) }, 'feat(mcp): add the budget');

    expect(check(base, head).status).toBe(0);
  });

  it('validates the first budget before accepting it as the baseline', () => {
    const { commit, check } = repository();
    const base = commit({}, 'chore: base');
    const head = commit({ [BUDGET_PATH]: '{"bytes":-1}' }, 'feat: add the budget');

    const run = check(base, head);

    expect([run.status, run.stderr]).toEqual([
      1,
      matching.stringContaining(`${BUDGET_PATH} must be a JSON object of whole byte counts`),
    ]);
  });

  it('fails from the command line when a pull request deletes the budget file', () => {
    const { git, commit, budget, check } = repository();
    const base = commit({ [BUDGET_PATH]: budget(1000) }, 'chore: base');
    git('rm', '--quiet', BUDGET_PATH);
    const head = commit({}, 'chore: drop the budget');

    const run = check(base, head);

    expect([run.status, run.stderr]).toEqual([
      1,
      matching.stringContaining(`${BUDGET_PATH} is missing at the head`),
    ]);
  });
});
