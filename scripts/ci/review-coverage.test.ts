import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { isolatedChildEnvironment } from '../../tests/isolated-home.ts';
import { parseDecision } from './review-decision.ts';
import { reviewGitText } from './review-git.ts';
import { planChange } from './review-plan.ts';

function fixture({ overlap = false, fix = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'coverage-flow-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  function write(path: string, data: string | Buffer) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, data);
  }
  const git = (...args: string[]) =>
    reviewGitText(repo, '-c', 'user.name=test', '-c', 'user.email=test@localhost', ...args).trim();
  function commit(path: string, text: string, subject = text) {
    write(join(repo, path), text);
    git('add', '.');
    git('commit', '-qm', subject);
    return git('rev-parse', 'HEAD');
  }

  write(join(repo, 'package.json'), '{"name":"fixture","private":true}');
  write(join(repo, 'pnpm-workspace.yaml'), 'packages: []\n');
  write(
    join(repo, 'scripts/security/policy-root.json'),
    '{"version":1,"protectedPaths":["scripts/security/**"]}',
  );
  write(
    join(repo, 'scripts/ci/modules.json'),
    JSON.stringify({
      modules: [
        { id: 'docs', roots: ['docs'] },
        { id: 'control-actions', roots: ['src/orders'], moneyPath: true },
        {
          id: 'root',
          roots: ['package.json', 'pnpm-workspace.yaml', 'scripts'],
        },
      ],
    }),
  );
  git('init', '-q');
  const original = commit('scripts/ci/review-plan.ts', 'planner');
  const guide = fix ? 'docs/src/demo.ts' : 'docs/src/content/docs/reference/demo.md';
  const reviewed = commit(guide, 'guide', fix ? 'fix(docs): correct the example' : 'guide');
  git('switch', '--detach', original);
  const base = commit(overlap ? guide : 'docs/src/content/docs/reference/formatting.md', 'target');
  git('switch', '--detach', reviewed);
  if (!overlap) git('merge', '--no-ff', '-m', 'refresh', base);
  const head = git('rev-parse', 'HEAD');

  const api = (path: string, data: unknown) =>
    write(join(root, path + '.response'), JSON.stringify(data));
  writeFileSync(
    join(root, 'gh'),
    `#!/bin/sh
[ "$1 $2 $3" = 'api --method GET' ] || exit 1
cd .. || exit 1
path="\${4#repos/org/app/}"
cat "$path.response" || exit 1
if [ -f "$path.next.response" ]; then mv "$path.next.response" "$path.response"; fi
`,
    { mode: 0o700 },
  );
  function upload(id: number, name: string) {
    const archive = execFileSync('zip', ['-q', '-', name + '.json'], {
      cwd: root,
    });
    const digest = 'sha256:' + createHash('sha256').update(archive).digest('hex');
    write(join(root, `actions/artifacts/${id}/zip.response`), archive);
    api(`actions/runs/${id}/artifacts?name=${name}`, {
      total_count: 1,
      artifacts: [{ id, name, expired: false, workflow_run: { id }, digest }],
    });
  }
  const repository = { full_name: 'org/app' };
  const actor = { login: 'operator' };
  const run = {
    repository,
    head_repository: repository,
    actor,
    run_attempt: 1,
    conclusion: 'success',
  };
  function ciRun(id: number, head: string, run_attempt = 1) {
    api(`actions/runs/${id}`, {
      ...run,
      id,
      head_sha: head,
      run_attempt,
      event: 'pull_request',
      path: '.github/workflows/ci.yml',
    });
  }
  function plan(id: number, base: string, head: string) {
    write(join(root, 'stendar-review-plan.json'), JSON.stringify(planChange({ repo, base, head })));
    upload(id, 'stendar-review-plan');
  }
  function ci(id: number, base: string, head: string) {
    ciRun(id, head);
    api(`actions/runs/${id}/jobs?per_page=100`, {
      jobs: [{ name: 'Plan change verification and review', conclusion: 'success' }],
    });
    plan(id, base, head);
  }
  ci(1, original, reviewed);
  ci(2, base, head);
  api('commits/main', { sha: base });
  api('collaborators/operator/permission', { permission: 'write' });
  function pullRequestAt(sha: string) {
    api('pulls/7', {
      node_id: 'PR_7',
      state: 'open',
      merged: false,
      draft: false,
      labels: [],
      user: actor,
      head: { sha, repo: { id: 1 } },
      base: { ref: 'main', repo: { id: 1 } },
    });
  }
  pullRequestAt(head);
  api('rules/branches/main?per_page=100&page=1', [
    {
      type: 'required_status_checks',
      parameters: { required_status_checks: [{ context: 'ci' }] },
    },
  ]);
  api(`commits/${head}/status?per_page=100&page=1`, {
    total_count: 1,
    statuses: [{ context: 'ci', state: 'success' }],
  });
  api(`commits/${head}/check-runs?check_name=ci&filter=latest&per_page=100&page=1`, {
    total_count: 0,
    check_runs: [],
  });
  const history =
    'actions/workflows/review-coverage.yml/runs?event=workflow_dispatch&branch=main&per_page=100';
  const recordRun = (id: number, head_sha: string, fields: Record<string, unknown> = {}) => ({
    ...run,
    id,
    run_number: id,
    display_title: 'Review coverage for PR 7',
    event: 'workflow_dispatch',
    path: '.github/workflows/review-coverage.yml',
    head_branch: 'main',
    head_sha,
    ...fields,
  });
  function publish(when: 'now' | 'afterRead' = 'now') {
    const id = when === 'now' ? 3 : 4;
    api(when === 'now' ? history : history + '.next', {
      workflow_runs: [recordRun(id, base)],
    });
    upload(id, 'review-decision');
  }
  function publishEarlier(
    decision: Record<string, unknown>,
    newer: unknown[] = [],
    recordedAt = original,
  ) {
    write(join(root, 'review-decision.json'), JSON.stringify(decision));
    api(history, {
      workflow_runs: [...newer, recordRun(9, base, { conclusion: null }), recordRun(3, recordedAt)],
    });
    upload(3, 'review-decision');
  }
  function queue(targetPath = 'docs/src/content/docs/reference/other.md') {
    git('switch', '--detach', base);
    const next = commit(targetPath, 'other');
    const candidate = commit(guide, 'guide');
    api('commits/main', { sha: next });
    api('commits/' + candidate, {
      sha: candidate,
      parents: [{ sha: next }],
      committer: { login: 'web-flow' },
      commit: {
        verification: { verified: true },
        tree: { sha: git('rev-parse', 'HEAD^{tree}') },
      },
    });
    plan(5, next, candidate);
    return {
      GROUP_REF: 'gh-readonly-queue/main/pr-7-' + next,
      GROUP_BASE: next,
      GROUP_HEAD: candidate,
      GITHUB_RUN_ID: '5',
      GITHUB_SHA: candidate,
      GITHUB_EVENT_NAME: 'merge_group',
    };
  }
  const summary = join(root, 'summary');
  function observe(phase: string, overrides: Record<string, string> = {}) {
    write(summary, '');
    const result = spawnSync(process.execPath, [resolve('scripts/ci/review-coverage.ts')], {
      cwd: repo,
      encoding: 'utf8',
      env: {
        ...isolatedChildEnvironment(),
        PATH: `${root}:${process.env.PATH}`,
        NODE_COMPILE_CACHE: join(root, 'cache'),
        GITHUB_STEP_SUMMARY: summary,
        GITHUB_REPOSITORY: 'org/app',
        GITHUB_ACTOR: 'operator',
        GITHUB_RUN_ATTEMPT: '1',
        GITHUB_RUN_ID: '9',
        GITHUB_REF: 'refs/heads/main',
        GITHUB_SHA: base,
        RUNNER_TEMP: root,
        REVIEW_PHASE: phase,
        REVIEW_PR: '7',
        REVIEW_HEAD: head,
        ...(phase === 'record'
          ? {
              REVIEW_BASE: base,
              REVIEW_PR_RUN: '2',
              REVIEW_REVIEWED_RUN: '1',
              REVIEW_ROUND: '1',
              REVIEW_VERDICT: 'primary-ready',
            }
          : {}),
        ...overrides,
      },
    });
    return {
      status: result.status,
      stderr: result.stderr,
      summary: readFileSync(summary, 'utf8'),
    };
  }
  function refuse(phase: string, overrides: Record<string, string> = {}) {
    const result = observe(phase, overrides);
    expect(result.summary).toContain('could not be confirmed');
    expect(result.summary).not.toContain('ready');
    expect(result.status, result.stderr).toBe(1);
    return result.stderr;
  }
  function publishCarry() {
    write(
      join(root, 'review-decision.json'),
      JSON.stringify({
        pullRequest: 7,
        base,
        head,
        prRun: 2,
        reviewedRun: 1,
        round: 1,
        verdict: 'primary-ready',
      }),
    );
    publish();
  }
  return {
    git,
    commit,
    ci,
    recordRun,
    publishEarlier,
    observe,
    refuse,
    recorded: () =>
      parseDecision(JSON.parse(readFileSync(join(root, 'review-decision.json'), 'utf8'))),
    original,
    reviewed,
    base,
    head,
    api,
    publish,
    publishCarry,
    queue,
    ciRun,
    plan,
    pullRequestAt,
  };
}

describe('review coverage observer', { timeout: 30_000 }, () => {
  it.each([false, true])(
    'reports both comparisons and private proof requirements through queue replay (fix %s)',
    (fix) => {
      const { observe, original, reviewed, base, head, publish, queue } = fixture({ fix });
      for (const phase of ['record', 'admission', 'candidate']) {
        const group = phase === 'candidate' ? queue() : undefined;
        const result = observe(phase, group);
        if (group)
          expect(result.summary).toContain(`queue ${group.GROUP_BASE}..${group.GROUP_HEAD}`);
        expect(result.status, result.stderr).toBe(0);
        expect(result.summary).toContain('reported ready');
        expect(result.summary.includes('PR fix proof requires a separate private check.')).toBe(
          fix,
        );
        expect(result.summary).toContain(`reviewed ${original}..${reviewed}`);
        expect(result.summary).toContain(`current ${base}..${head}`);
        if (phase === 'record') publish();
      }
    },
  );

  it('records an extra round only with its go-ahead note and keeps the true round through admission', () => {
    const { observe, refuse, publish, recorded } = fixture();
    const goAhead = 'A maintainer gave the go-ahead for this extra round';
    expect(refuse('record', { REVIEW_ROUND: '7' })).toContain('Invalid review decision');
    const result = observe('record', {
      REVIEW_ROUND: '7',
      REVIEW_GO_AHEAD: goAhead,
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.summary).toContain(`round 7 (${goAhead})`);
    expect(recorded()).toMatchObject({ round: 7, goAhead });
    publish();
    const admission = observe('admission');
    expect(admission.status, admission.stderr).toBe(0);
    expect(admission.summary).toContain(`round 7 (${goAhead})`);
  });

  it('refuses to carry a review over a change to the same path', () => {
    expect(fixture({ overlap: true }).refuse('record')).toContain('overlaps');
  });

  it('rechecks path overlap at admission even for a stored carry', () => {
    const { publishCarry, refuse } = fixture({ overlap: true });
    publishCarry();
    expect(refuse('admission')).toContain('overlaps');
  });

  it('refuses an identical patch when a disjoint financial change lands before the queue', () => {
    const { publishCarry, refuse, queue } = fixture();
    publishCarry();
    expect(refuse('candidate', queue('src/orders/pay.ts'))).toContain('requires fresh review');
  });

  it('distinguishes a first-attempt success from a rerun for the same PR head', () => {
    const { observe, refuse, ciRun, head } = fixture();
    ciRun(6, head, 2);
    expect(refuse('record', { REVIEW_PR_RUN: '6' })).toContain('first attempt');
    const original = observe('record', { REVIEW_PR_RUN: '2' });
    expect(original.status, original.stderr).toBe(0);
  });

  it('refuses missing, misattributed or rerun evidence for the original review', () => {
    const { refuse, ciRun, api, head, reviewed } = fixture();
    ciRun(1, head);
    expect(refuse('record')).toContain('reviewed head');
    ciRun(1, reviewed, 2);
    expect(refuse('record')).toContain('first attempt');
    ciRun(1, reviewed);
    api('actions/runs/1/artifacts?name=stendar-review-plan', {
      total_count: 0,
      artifacts: [],
    });
    expect(refuse('record')).toContain('artifact');
  });

  it('requires current PR evidence for the exact protected base and head', () => {
    const { refuse, original, reviewed, head, plan } = fixture();
    expect(refuse('record', { REVIEW_BASE: original })).toContain('protected main');
    expect(refuse('record', { REVIEW_HEAD: reviewed })).toContain('current PR plan');
    plan(2, original, head);
    expect(refuse('record')).toContain('current PR plan');
  });

  it('rechecks the latest decision and protected main during admission', () => {
    const { observe, refuse, publish, api, original, reviewed } = fixture();
    const recorded = observe('record', { REVIEW_REVIEWED_RUN: '' });
    expect(recorded.status, recorded.stderr).toBe(0);
    publish();
    refuse('invalid');
    expect(refuse('admission', { GITHUB_RUN_ATTEMPT: '2' })).toContain('rerun');
    refuse('admission', { REVIEW_HEAD: reviewed });
    refuse('admission', { GITHUB_SHA: original });
    publish('afterRead');
    expect(refuse('admission')).toContain('decision changed');
    api('commits/main', { sha: original });
    expect(refuse('admission')).toContain('Main moved');
  });

  it('names the admission reason when a required check has not passed at the reviewed head', () => {
    const { observe, refuse, publish, api, head } = fixture();
    const recorded = observe('record', { REVIEW_REVIEWED_RUN: '' });
    expect(recorded.status, recorded.stderr).toBe(0);
    publish();
    api(`commits/${head}/status?per_page=100&page=1`, {
      total_count: 1,
      statuses: [{ context: 'ci', state: 'pending' }],
    });
    expect(refuse('admission')).toContain(
      `PR admission requirements are not met: required check ci has not passed at ${head}`,
    );
  });

  it('names the stale decision when the queued PR moved past the recorded head', () => {
    const { observe, refuse, publish, api, queue, head, pullRequestAt } = fixture();
    const recorded = observe('record', { REVIEW_REVIEWED_RUN: '' });
    expect(recorded.status, recorded.stderr).toBe(0);
    publish();
    const group = queue();
    const moved = 'e'.repeat(40);
    pullRequestAt(moved);
    api('commits/' + group.GROUP_HEAD, {
      sha: group.GROUP_HEAD,
      parents: [{ sha: group.GROUP_BASE }],
      committer: { login: 'web-flow' },
      commit: {
        verification: { verified: true },
        tree: { sha: 'f'.repeat(40) },
      },
    });
    expect(refuse('candidate', group)).toContain(
      `The latest review decision for PR 7 covers head ${head}, but the queued PR is at ${moved}`,
    );
  });

  it('refuses to carry an emergency exception to a different queue base', () => {
    const { observe, refuse, publish, base, head, queue } = fixture();
    const now = Date.now();
    const REVIEW_EXCEPTION = JSON.stringify({
      pullRequest: 7,
      base,
      head,
      reason: 'incident',
      issuedAt: new Date(now - 60_000).toISOString(),
      expiresAt: new Date(now + 60_000).toISOString(),
    });
    const recorded = observe('record', {
      REVIEW_REVIEWED_RUN: '',
      REVIEW_VERDICT: 'emergency',
      REVIEW_EXCEPTION,
    });
    expect(recorded.status, recorded.stderr).toBe(0);
    publish();
    expect(refuse('candidate', { ...queue(), REVIEW_EXCEPTION })).toContain('different base');
  });
  describe('refresh-only rounds', () => {
    const last = {
      pullRequest: 7,
      prRun: 1,
      round: 3,
      verdict: 'primary-ready',
    };
    const refresh = (refreshOf: string, fields: Record<string, string> = {}) => ({
      REVIEW_REVIEWED_RUN: '',
      REVIEW_ROUND: '3',
      REVIEW_REFRESH_OF: refreshOf,
      ...fields,
    });

    it('records a ready review of a clean merge of main at the same round, with no go-ahead', () => {
      const { observe, publishEarlier, publish, recorded, original, reviewed, base, head } =
        fixture();
      publishEarlier({ ...last, base: original, head: reviewed });
      const result = observe('record', refresh(reviewed));
      expect(result.status, result.stderr).toBe(0);
      const round = `round 3 (refresh-only review of ${reviewed} merged with main, not counted)`;
      expect(result.summary).toContain(round);
      expect(result.summary).toContain(`reviewed ${base}..${head}`);
      expect(recorded()).toMatchObject({ round: 3, refreshOf: reviewed });
      expect(recorded()).not.toHaveProperty('goAhead');
      publish();
      const admission = observe('admission');
      expect(admission.status, admission.stderr).toBe(0);
      expect(admission.summary).toContain(round);
    });

    it('keeps an approved extra round and its note without asking for another', () => {
      const { observe, refuse, publishEarlier, reviewed, original } = fixture();
      const goAhead = 'A maintainer gave the go-ahead for this extra round';
      publishEarlier({
        ...last,
        round: 4,
        goAhead,
        base: original,
        head: reviewed,
      });
      expect(
        refuse('record', refresh(reviewed, { REVIEW_ROUND: '5', REVIEW_GO_AHEAD: goAhead })),
      ).toContain('keeps round 4 and its go-ahead note');
      const result = observe(
        'record',
        refresh(reviewed, { REVIEW_ROUND: '4', REVIEW_GO_AHEAD: goAhead }),
      );
      expect(result.status, result.stderr).toBe(0);
    });

    function mergeMainAgain(context: ReturnType<typeof fixture>) {
      const { git, commit, ci, api, pullRequestAt, base, head } = context;
      git('switch', '--detach', base);
      const next = commit('docs/src/content/docs/reference/later.md', 'later');
      git('switch', '--detach', head);
      git('merge', '--no-ff', '-m', 'refresh again', next);
      const again = git('rev-parse', 'HEAD');
      ci(6, next, again);
      api('commits/main', { sha: next });
      pullRequestAt(again);
      api(`commits/${again}/status?per_page=100&page=1`, {
        total_count: 1,
        statuses: [{ context: 'ci', state: 'success' }],
      });
      api(`commits/${again}/check-runs?check_name=ci&filter=latest&per_page=100&page=1`, {
        total_count: 0,
        check_runs: [],
      });
      return { GITHUB_SHA: next, REVIEW_BASE: next, REVIEW_HEAD: again, REVIEW_PR_RUN: '6' };
    }

    it('accepts several clean merges of main since the last reviewed head', () => {
      const context = fixture();
      const { observe, publishEarlier, original, reviewed } = context;
      const current = mergeMainAgain(context);
      publishEarlier({ ...last, base: original, head: reviewed });
      const result = observe('record', refresh(reviewed, current));
      expect(result.status, result.stderr).toBe(0);
      expect(result.summary).toContain('not counted');
    });

    it('refreshes from the review a carried decision rests on, not from the carried head', () => {
      const context = fixture();
      const { observe, refuse, publishEarlier, reviewed, base, head } = context;
      const current = mergeMainAgain(context);
      const carry = { ...last, base, head, prRun: 2, reviewedRun: 1 };
      publishEarlier(carry, [], base);
      const stderr = refuse('record', refresh(head, current));
      expect(stderr).toContain(`carries a review of head ${reviewed}, not ${head}`);
      expect(stderr).toContain('so this round counts toward the limit');
      const result = observe('record', refresh(reviewed, current));
      expect(result.status, result.stderr).toBe(0);
      expect(result.summary).toContain(`refresh-only review of ${reviewed}`);
    });

    it.each([
      ['a commit after the merge', 'not a merge of main'],
      ['an edit inside the merge', 'differs from a clean automatic merge'],
      ['a merge of a commit outside main', 'not a merge of main'],
      ['a merge of an older main only', 'does not merge the current main'],
    ] as const)('counts a round whose head adds %s', (change, reason) => {
      const { refuse, publishEarlier, git, commit, original, reviewed, base, head } = fixture();
      publishEarlier({ ...last, base: original, head: reviewed });
      let env = refresh(reviewed);
      if (change === 'a merge of an older main only') {
        git('switch', '--detach', base);
        const next = commit('docs/src/content/docs/reference/later.md', 'later');
        env = refresh(reviewed, { GITHUB_SHA: next, REVIEW_BASE: next });
      } else {
        git('switch', '--detach', head);
        if (change === 'a commit after the merge')
          commit('docs/src/content/docs/reference/demo.md', 'changed');
        if (change === 'an edit inside the merge') {
          writeFileSync(
            join(git('rev-parse', '--show-toplevel'), 'docs/src/content/docs/reference/demo.md'),
            'edited',
          );
          git('commit', '-qa', '--amend', '--no-edit');
        }
        if (change === 'a merge of a commit outside main') {
          git('switch', '--detach', original);
          const side = commit('docs/src/content/docs/reference/side.md', 'side');
          git('switch', '--detach', head);
          git('merge', '--no-ff', '-m', 'side', side);
        }
        env = refresh(reviewed, { REVIEW_HEAD: git('rev-parse', 'HEAD') });
      }
      const stderr = refuse('record', env);
      expect(stderr).toContain(reason);
      expect(stderr).toContain('so this round counts toward the limit');
    });

    it.each([
      ['a hold', { verdict: 'hold' }, 'is hold, not ready'],
      ['a different head', { head: 'c'.repeat(40) }, 'covers head ' + 'c'.repeat(40)],
      ['a different round', { round: 2 }, 'keeps round 2'],
    ] as const)('counts a round when the latest decision is %s', (_, change, reason) => {
      const { refuse, publishEarlier, original, reviewed } = fixture();
      publishEarlier({ ...last, base: original, head: reviewed, ...change });
      expect(refuse('record', refresh(reviewed))).toContain(reason);
    });

    it('confirms only the newest earlier decision and waits for one still being recorded', () => {
      const { observe, refuse, publishEarlier, recordRun, original, reviewed, base } = fixture();
      const ready = { ...last, base: original, head: reviewed };
      publishEarlier(ready, [recordRun(6, base, { conclusion: null })]);
      expect(refuse('record', refresh(reviewed))).toContain('still being recorded');
      publishEarlier(ready, [recordRun(5, base, { conclusion: 'failure' })]);
      const stderr = refuse('record', refresh(reviewed));
      expect(stderr).toContain('newest earlier decision run for PR 7 did not succeed');
      expect(stderr).toContain('so this round counts toward the limit');
      publishEarlier(ready, [recordRun(2, base, { conclusion: 'failure' })]);
      const result = observe('record', refresh(reviewed));
      expect(result.status, result.stderr).toBe(0);
    });

    it('needs an earlier decision before a round can be refresh-only', () => {
      const { refuse, api, reviewed } = fixture();
      api(
        'actions/workflows/review-coverage.yml/runs?event=workflow_dispatch&branch=main&per_page=100',
        { workflow_runs: [] },
      );
      expect(refuse('record', refresh(reviewed))).toContain('No earlier decision for PR 7');
    });
  });
});
