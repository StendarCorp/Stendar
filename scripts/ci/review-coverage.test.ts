import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { isolatedChildEnvironment } from '../../tests/isolated-home.ts';
import { parseDecision } from './review-decision.ts';
import { reviewGitText } from './review-git.ts';
import { planChange } from './review-plan.ts';

function fixture({ overlap = false, fix = false, risk = false } = {}) {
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
        { id: 'control', roots: ['control'], moneyPath: true },
        { id: 'root', roots: ['package.json', 'pnpm-workspace.yaml', 'scripts'] },
      ],
    }),
  );
  git('init', '-q');
  const original = commit('scripts/ci/review-plan.ts', 'planner');
  const guide = risk
    ? 'control/src/authority/demo.ts'
    : fix
      ? 'docs/src/demo.ts'
      : 'docs/src/content/docs/reference/demo.md';
  const reviewed = commit(guide, 'guide', fix ? 'fix(docs): correct the example' : 'guide');
  git('switch', '--detach', original);
  const base = commit(overlap ? guide : 'docs/src/content/docs/reference/formatting.md', 'target');
  git('switch', '--detach', reviewed);
  if (!overlap) git('merge', '--no-ff', '-m', 'refresh', base);
  const head = git('rev-parse', 'HEAD');

  const api = (path: string, data: unknown) =>
    write(join(root, path + '.response'), JSON.stringify(data));
  const withhold = (path: string) => rmSync(join(root, path + '.response'));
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
      created_at: '2026-01-01T00:00:00Z',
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
  function checksPass(sha: string) {
    api(`commits/${sha}/status?per_page=100&page=1`, {
      total_count: 1,
      statuses: [{ context: 'ci', state: 'success' }],
    });
    api(`commits/${sha}/check-runs?check_name=ci&filter=latest&per_page=100&page=1`, {
      total_count: 0,
      check_runs: [],
    });
  }
  checksPass(head);
  const history =
    'actions/workflows/review-coverage.yml/runs?event=workflow_dispatch&branch=main&per_page=100';
  function listed(id: number) {
    return {
      ...run,
      id,
      run_number: id,
      status: 'completed',
      display_title: 'Review coverage for PR 7',
      event: 'workflow_dispatch',
      path: '.github/workflows/review-coverage.yml',
      head_branch: 'main',
      head_sha: base,
    };
  }
  function publish(when: 'now' | 'afterRead' = 'now') {
    const ids = when === 'now' ? [3] : [4, 3];
    api(when === 'now' ? history : history + '.next', {
      total_count: ids.length,
      workflow_runs: ids.map(listed),
    });
    upload(ids[0] ?? 3, 'review-decision');
  }
  function recordRun(id: number, recordedBase: string, outcome: Record<string, unknown> = {}) {
    return {
      ...run,
      id,
      run_number: id,
      status: 'completed',
      display_title: 'Review coverage for PR 7',
      event: 'workflow_dispatch',
      path: '.github/workflows/review-coverage.yml',
      head_branch: 'main',
      head_sha: recordedBase,
      ...outcome,
    };
  }
  function publishRuns(...runs: ReturnType<typeof recordRun>[]) {
    api(history, { total_count: runs.length, workflow_runs: runs });
    const [latest] = runs;
    if (latest?.conclusion === 'success') upload(latest.id, 'review-decision');
  }
  function advance() {
    git('switch', '--detach', base);
    const next = commit('docs/src/content/docs/reference/later.md', 'later');
    git('switch', '--detach', head);
    git('merge', '--no-ff', '-m', 'refresh', next);
    const refreshed = git('rev-parse', 'HEAD');
    ci(8, next, refreshed);
    api('commits/main', { sha: next });
    pullRequestAt(refreshed);
    checksPass(refreshed);
    return { base: next, head: refreshed };
  }
  function publishEarlier(
    decision: Record<string, unknown>,
    newer: unknown[] = [],
    recordedAt = original,
  ) {
    write(join(root, 'review-decision.json'), JSON.stringify(decision));
    api(history, {
      total_count: newer.length + 2,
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
      stdout: result.stdout,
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
  const decisionFile = join(root, 'review-decision.json');
  function publishCarry() {
    writeDecision({ reviewedRun: 1 });
    publish();
  }
  function writeDecision(change: Record<string, unknown> = {}) {
    write(
      decisionFile,
      JSON.stringify({
        pullRequest: 7,
        base,
        head,
        prRun: 2,
        round: 1,
        verdict: 'primary-ready',
        ...change,
      }),
    );
  }
  return {
    git,
    commit,
    ci,
    publishEarlier,
    observe,
    refuse,
    recorded: () => parseDecision(JSON.parse(readFileSync(decisionFile, 'utf8'))),
    decisionFile,
    writeDecision,
    recordRun,
    publishRuns,
    advance,
    original,
    reviewed,
    base,
    head,
    api,
    withhold,
    history,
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

describe('review handoff check', { timeout: 60_000 }, () => {
  const fresh = { REVIEW_REVIEWED_RUN: '' };
  function at(comparison: { base: string; head: string }) {
    return { GITHUB_SHA: comparison.base, REVIEW_HEAD: comparison.head };
  }
  function expectReady(result: ReturnType<ReturnType<typeof fixture>['observe']>) {
    expect(result.status, result.stderr + result.summary).toBe(0);
    expect(result.summary).toContain('Ready to hand off: ');
    expect(result.stdout).toMatch(/^::notice title=Ready to hand off::Ready to hand off: /);
    return result.summary;
  }
  const recordNext =
    'Resolve the reason, verify the review of the current comparison of PR 7, record its actual decision with Observe review coverage, then run this check again.';
  const unreadableNext = (run: string) =>
    `do not hand off or queue PR 7 yet. This does not show that PR 7 has no decision. Run this check again, and if the evidence still cannot be confirmed, check ${run} and the review history by hand before recording anything.`;
  function expectNotReady(
    result: ReturnType<ReturnType<typeof fixture>['observe']>,
    next = `do not hand off or queue PR 7. ${recordNext}`,
  ) {
    expect(result.status).toBe(1);
    expect(result.summary).toContain(
      'Review coverage could not be confirmed. Not ready to hand off: ',
    );
    expect(result.summary).not.toContain('Ready to hand off');
    expect(result.stdout).toMatch(/^::error title=Not ready to hand off::Not ready to hand off: /);
    expect(result.summary).toContain(`Next step: ${next}`);
    expect(result.stdout).toContain(`Next step: ${next}`);
    return result.summary;
  }

  it('flags a decision left at the old comparison after a refresh and clears once the final decision is recorded', () => {
    const { observe, publishRuns, recordRun, advance, base, head, decisionFile } = fixture();
    const first = observe('record', { ...fresh, REVIEW_ROUND: '2' });
    expect(first.status, first.stderr).toBe(0);
    publishRuns(recordRun(3, base));
    expect(expectReady(observe('handoff'))).toContain(
      `expected ${base}..${head}, recorded ${base}..${head}, decision run 3, PR CI run 2, round 2.`,
    );

    const refreshed = advance();
    const stale = expectNotReady(
      observe('handoff', at(refreshed)),
      `do not hand off or queue PR 7. Resolve the reason, verify the review of ${refreshed.base}..${refreshed.head}, record its actual decision with Observe review coverage, then run this check again.`,
    );
    expect(stale).toContain(
      `The latest review decision for PR 7 covers ${base}..${head}, not the current ${refreshed.base}..${refreshed.head}, so the decision is stale.`,
    );
    expect(stale).toContain(
      `Repository org/app, PR 7, expected ${refreshed.base}..${refreshed.head}, recorded ${base}..${head}, decision run 3, PR CI run 2, round 2.`,
    );

    const final = observe('record', {
      ...fresh,
      ...at(refreshed),
      REVIEW_BASE: refreshed.base,
      REVIEW_PR_RUN: '8',
      REVIEW_ROUND: '3',
    });
    expect(final.status, final.stderr).toBe(0);
    publishRuns(recordRun(4, refreshed.base), recordRun(3, base));
    rmSync(decisionFile);
    const ready = expectReady(observe('handoff', at(refreshed)));
    expect(ready).toContain(
      `expected ${refreshed.base}..${refreshed.head}, recorded ${refreshed.base}..${refreshed.head}, decision run 4, PR CI run 8, round 3.`,
    );
    expect(ready).toContain(
      `Next step: hand off PR 7 at ${refreshed.head}, and whoever queues it runs this check again just before queueing.`,
    );
    expect(existsSync(decisionFile)).toBe(false);
  });

  it('accepts an eligible carry recorded at the refreshed head with the original run and its round', () => {
    const { observe, publishRuns, recordRun, advance, base, head } = fixture();
    expect(observe('record', { ...fresh, REVIEW_ROUND: '2' }).status).toBe(0);
    publishRuns(recordRun(3, base));
    const refreshed = advance();
    expect(observe('handoff', at(refreshed)).summary).toContain('so the decision is stale.');
    const carry = observe('record', {
      ...at(refreshed),
      REVIEW_BASE: refreshed.base,
      REVIEW_PR_RUN: '8',
      REVIEW_REVIEWED_RUN: '2',
      REVIEW_ROUND: '2',
    });
    expect(carry.status, carry.stderr).toBe(0);
    publishRuns(recordRun(4, refreshed.base), recordRun(3, base));
    expect(expectReady(observe('handoff', at(refreshed)))).toContain(
      `reviewed ${base}..${head}, current ${refreshed.base}..${refreshed.head}, round 2, required reviewers 1. Repository org/app, PR 7, expected ${refreshed.base}..${refreshed.head}, recorded ${refreshed.base}..${refreshed.head}, decision run 4, PR CI run 8, reviewed CI run 2, round 2.`,
    );
  });

  it('never treats green CI as a decision when none is recorded', () => {
    const { observe, publishRuns, base, head } = fixture();
    publishRuns();
    expect(expectNotReady(observe('handoff'))).toContain(
      `No recent review decision from main for PR 7. Record one with Observe review coverage at its current head before it is queued, including when it is queued by hand. Repository org/app, PR 7, expected ${base}..${head}, recorded none.`,
    );
  });

  it.each([{ conclusion: 'failure' }, { status: 'in_progress', conclusion: null }])(
    'never falls back to an older pass under a newer %o dispatch',
    (outcome) => {
      const { observe, publishRuns, recordRun, base } = fixture();
      expect(observe('record', fresh).status).toBe(0);
      publishRuns(recordRun(4, base, outcome), recordRun(3, base));
      const result = expectNotReady(observe('handoff'), unreadableNext('the decision run'));
      expect(result).toContain(
        'The review history for PR 7 could not be read or confirmed (Expected a successful first attempt of the selected GitHub workflow), so it is unknown whether PR 7 has a current decision.',
      );
      expect(result).toContain(', recorded unknown. Next step');
      expect(result).not.toContain('decision run 3');
    },
  );

  it('keeps a decision recorded by a blank actor unconfirmed, naming no run and giving no definitive step', () => {
    const { observe, publishRuns, recordRun, base } = fixture();
    expect(observe('record', fresh).status).toBe(0);
    publishRuns(recordRun(4, base, { actor: { login: ' ' } }), recordRun(3, base));
    const result = observe('handoff');
    expectNotReady(result, unreadableNext('the decision run'));
    for (const text of [result.summary, result.stdout]) {
      expect(text).toContain(
        'The review history for PR 7 could not be read or confirmed (Expected a successful first attempt of the selected GitHub workflow), so it is unknown whether PR 7 has a current decision.',
      );
      expect(text).toContain(', recorded unknown. Next step');
      for (const definitive of ['decision run 3', 'decision run 4', 'wait for', 'Record a fresh'])
        expect(text).not.toContain(definitive);
    }
  });

  it('names a stale request, not a stale decision, when the PR moved on and the decision covers its current head', () => {
    const { observe, publishRuns, recordRun, advance, base, head } = fixture();
    expect(observe('record', { ...fresh, REVIEW_ROUND: '2' }).status).toBe(0);
    const refreshed = advance();
    expect(
      observe('record', {
        ...fresh,
        ...at(refreshed),
        REVIEW_BASE: refreshed.base,
        REVIEW_PR_RUN: '8',
        REVIEW_ROUND: '3',
      }).status,
    ).toBe(0);
    publishRuns(recordRun(4, refreshed.base), recordRun(3, base));

    const old = expectNotReady(
      observe('handoff', { GITHUB_SHA: refreshed.base, REVIEW_HEAD: head }),
      `run this check again with the current head ${refreshed.head}. Do not record a new decision for the old head.`,
    );
    expect(old).toContain(
      `The check asked about ${refreshed.base}..${head}, but PR 7 is now at ${refreshed.base}..${refreshed.head}, which the latest decision covers, so the request is out of date.`,
    );
    expect(old).toContain(
      `expected ${refreshed.base}..${head}, current ${refreshed.base}..${refreshed.head}, recorded ${refreshed.base}..${refreshed.head}, decision run 4, PR CI run 8, round 3.`,
    );
    expect(old).not.toContain('so the decision is stale');
  });

  it('reports an unclassified mismatch when neither the request nor the decision is current', () => {
    const { observe, publishRuns, recordRun, advance, base, head } = fixture();
    expect(observe('record', fresh).status).toBe(0);
    publishRuns(recordRun(3, base));
    const refreshed = advance();
    const result = expectNotReady(
      observe('handoff', { GITHUB_SHA: refreshed.base, REVIEW_HEAD: head }),
      `do not hand off or queue PR 7. Confirm its current comparison ${refreshed.base}..${refreshed.head} and run this check with that head. Record a fresh decision only after verifying the review of that comparison.`,
    );
    expect(result).toContain(
      `The latest review decision for PR 7 covers ${base}..${head}, the check asked about ${refreshed.base}..${head}, and PR 7 is now at ${refreshed.base}..${refreshed.head}, so neither the request nor the decision matches the current comparison.`,
    );
  });

  it('keeps unreadable history apart from a missing decision', () => {
    const { observe, publish, withhold, history } = fixture();
    expect(observe('record', fresh).status).toBe(0);
    publish();
    withhold(history);
    const result = expectNotReady(observe('handoff'), unreadableNext('the decision run'));
    expect(result).toContain(
      'The review history for PR 7 could not be read or confirmed (GitHub did not return it), so it is unknown whether PR 7 has a current decision.',
    );
    expect(result).toContain(', recorded unknown. Next step');
    expect(result).not.toContain('No recent review decision');
    expect(result).not.toContain('recorded none');
  });

  it.each([
    [
      'the artifact listing',
      'actions/runs/3/artifacts?name=review-decision',
      'GitHub did not return it',
    ],
    ['the artifact archive', 'actions/artifacts/3/zip', 'GitHub did not return it'],
  ])('keeps the selected decision run when %s cannot be read', (_what, path, detail) => {
    const { observe, publish, withhold } = fixture();
    expect(observe('record', fresh).status).toBe(0);
    publish();
    withhold(path);
    const result = expectNotReady(observe('handoff'), unreadableNext('decision run 3'));
    expect(result).toContain(
      `The decision recorded by run 3 for PR 7 could not be read or verified (${detail}), so it neither covers nor clears the PR.`,
    );
    expect(result).toContain(', recorded unverified in decision run 3. Next step');
  });

  it('keeps the selected decision run when its artifact has expired', () => {
    const { observe, publish, api } = fixture();
    expect(observe('record', fresh).status).toBe(0);
    publish();
    api('actions/runs/3/artifacts?name=review-decision', {
      total_count: 1,
      artifacts: [
        { id: 3, name: 'review-decision', expired: true, workflow_run: { id: 3 }, digest: 'x' },
      ],
    });
    expect(expectNotReady(observe('handoff'), unreadableNext('decision run 3'))).toContain(
      'The decision recorded by run 3 for PR 7 could not be read or verified (Invalid or expired review-decision artifact for run 3), so it neither covers nor clears the PR. Repository org/app, PR 7, expected',
    );
  });

  it.each([
    [{ verdict: 'hold' }, 'Review is on hold.'],
    [{ prRun: 1 }, 'The current PR plan does not cover the requested base and head.'],
  ])('refuses a recorded %o decision', (change, why) => {
    const { observe, publish, writeDecision } = fixture();
    writeDecision(change);
    publish();
    expect(expectNotReady(observe('handoff'))).toContain(why);
  });

  it('reports a decision that does not match its recording run as unverified, not as one to replace', () => {
    const { observe, publish, writeDecision } = fixture();
    writeDecision({ pullRequest: 8 });
    publish();
    const result = expectNotReady(observe('handoff'), unreadableNext('decision run 3'));
    expect(result).toContain(
      'The decision recorded by run 3 for PR 7 could not be read or verified (Decision does not match the recording workflow), so it neither covers nor clears the PR.',
    );
    expect(result).toContain(', recorded unverified in decision run 3. Next step');
  });

  it.each([
    ['missing', undefined],
    ['malformed', 'not-a-commit'],
  ])(
    'reports a %s PR head on a matching request as unreadable and keeps the decision it read',
    (_what, sha) => {
      const { observe, publish, api, base, head } = fixture();
      expect(observe('record', fresh).status).toBe(0);
      publish();
      api('pulls/7', {
        node_id: 'PR_7',
        created_at: '2026-01-01T00:00:00Z',
        state: 'open',
        merged: false,
        draft: false,
        labels: [],
        user: { login: 'operator' },
        head: { sha, repo: { id: 1 } },
        base: { ref: 'main', repo: { id: 1 } },
      });
      const result = expectNotReady(observe('handoff'), unreadableNext('decision run 3'));
      expect(result).toContain(
        'GitHub did not return the current head of PR 7, so the comparison for PR 7 cannot be confirmed.',
      );
      expect(result).toContain(
        `recorded ${base}..${head}, decision run 3, PR CI run 2, round 1. Next step`,
      );
    },
  );

  it.each(['head', 'main'] as const)(
    'keeps the handoff unconfirmed when the first read of the %s conflicts with the expected comparison, even if later reads agree',
    (what) => {
      const { observe, publish, api, base, head } = fixture();
      expect(observe('record', fresh).status).toBe(0);
      publish();
      const other = 'e'.repeat(40);
      if (what === 'head') {
        const pullRequest = (sha: string) => ({
          node_id: 'PR_7',
          created_at: '2026-01-01T00:00:00Z',
          state: 'open',
          merged: false,
          draft: false,
          labels: [],
          user: { login: 'operator' },
          head: { sha, repo: { id: 1 } },
          base: { ref: 'main', repo: { id: 1 } },
        });
        api('pulls/7', pullRequest(other));
        api('pulls/7.next', pullRequest(head));
      } else {
        api('commits/main', { sha: other });
        api('commits/main.next', { sha: base });
      }
      const result = observe('handoff');
      expectNotReady(result, unreadableNext('decision run 3'));
      const conflict =
        what === 'head'
          ? `PR 7 moved from ${head} to ${other} when the check started`
          : `Main moved from ${base} to ${other} when the check started`;
      for (const text of [result.summary, result.stdout]) {
        expect(text).toContain(`${conflict}, so the comparison for PR 7 cannot be confirmed.`);
        expect(text).toContain(
          `expected ${base}..${head}, current ${what === 'head' ? `${base}..${other}` : `${other}..${head}`}, recorded ${base}..${head}, decision run 3, PR CI run 2, round 1. Next step`,
        );
      }
    },
  );

  it('reports history that regresses to an older run during the check as changed, keeping the selected decision and never calling it newer', () => {
    const { observe, publishRuns, recordRun, api, history, base, head } = fixture();
    expect(observe('record', { ...fresh, REVIEW_ROUND: '2' }).status).toBe(0);
    publishRuns(recordRun(4, base), recordRun(3, base));
    api(history + '.next', { total_count: 1, workflow_runs: [recordRun(3, base)] });
    const result = observe('handoff');
    expectNotReady(
      result,
      'run this check again so it reads the latest decision. Do not record another decision meanwhile.',
    );
    for (const text of [result.summary, result.stdout]) {
      expect(text).toContain(
        'The review decision changed during the check: the latest decision for PR 7 is now decision run 3, not decision run 4 that was read.',
      );
      expect(text).toContain(
        `recorded ${base}..${head}, decision run 4, PR CI run 2, round 2, latest decision run now 3. Next step`,
      );
      expect(text).not.toContain('newer');
    }
  });

  it('never reports a different run with an older number as a newer decision', () => {
    const { observe, publish, api, history, recordRun, base, head } = fixture();
    expect(observe('record', fresh).status).toBe(0);
    publish();
    api(history + '.next', {
      total_count: 1,
      workflow_runs: [recordRun(9, base, { run_number: 2 })],
    });
    const result = observe('handoff');
    expectNotReady(
      result,
      'run this check again so it reads the latest decision. Do not record another decision meanwhile.',
    );
    for (const text of [result.summary, result.stdout]) {
      expect(text).toContain(
        'The review decision changed during the check: the latest decision for PR 7 is now decision run 9, not decision run 3 that was read.',
      );
      expect(text).toContain(
        `recorded ${base}..${head}, decision run 3, PR CI run 2, round 1, latest decision run now 9. Next step`,
      );
      expect(text).not.toContain('newer');
    }
  });

  it('does not call a decision missing when the history has more runs than it read', () => {
    const { observe, api, history, recordRun, base } = fixture();
    api(history, {
      total_count: 150,
      workflow_runs: Array.from({ length: 100 }, (_, index) =>
        recordRun(200 - index, base, { display_title: 'Review coverage for PR 8' }),
      ),
    });
    const result = expectNotReady(observe('handoff'), unreadableNext('the decision run'));
    expect(result).toContain(
      'The review history for PR 7 could not be read or confirmed (GitHub did not return it), so it is unknown whether PR 7 has a current decision.',
    );
    expect(result).not.toContain('No recent review decision');
    expect(result).not.toContain('recorded none');
  });

  it.each([
    ['commit of main', 'commits/main', {}],
    [
      'head of PR 7',
      'pulls/7',
      { node_id: 'PR_7', created_at: '2026-01-01T00:00:00Z', head: { repo: { id: 1 } } },
    ],
  ])(
    'reports a missing current %s as unreadable and keeps the decision it read',
    (what, path, response) => {
      const { observe, publish, api, base, head } = fixture();
      expect(observe('record', fresh).status).toBe(0);
      publish();
      api(path, response);
      const result = expectNotReady(
        observe('handoff', { REVIEW_HEAD: 'f'.repeat(40) }),
        unreadableNext('decision run 3'),
      );
      expect(result).toContain(
        `GitHub did not return the current ${what}, so the comparison for PR 7 cannot be confirmed.`,
      );
      expect(result).toContain(
        `recorded ${base}..${head}, decision run 3, PR CI run 2, round 1. Next step`,
      );
      expect(result).not.toContain('undefined');
    },
  );

  it('keeps the handoff unconfirmed when the final recheck finds an unfinished dispatch, keeping the earlier decision labelled as its own', () => {
    const { observe, publish, api, history, recordRun, base, head } = fixture();
    expect(observe('record', fresh).status).toBe(0);
    publish();
    api(history + '.next', {
      total_count: 2,
      workflow_runs: [
        recordRun(4, base, { status: 'in_progress', conclusion: null }),
        recordRun(3, base),
      ],
    });
    const result = observe('handoff');
    expectNotReady(result, unreadableNext('decision run 3'));
    for (const text of [result.summary, result.stdout]) {
      expect(text).toContain(
        'The review history could not be confirmed again during the check (Expected a successful first attempt of the selected GitHub workflow), so decision run 3 is no longer confirmed as the latest record.',
      );
      expect(text).toContain(
        `recorded ${base}..${head}, decision run 3, PR CI run 2, round 1. Next step`,
      );
      expect(text).not.toContain('wait for');
    }
  });

  it.each([
    [
      'first read stops short of when the PR opened',
      'history',
      'The review history for PR 7 could not be read or confirmed (Review history could not be read back to when the PR opened), so it is unknown whether PR 7 has a current decision.',
      'the decision run',
    ],
    [
      'final recheck stops short of when the PR opened',
      'recheck',
      'The review history could not be confirmed again during the check (Review history could not be read back to when the PR opened), so decision run 3 is no longer confirmed as the latest record.',
      'decision run 3',
    ],
    [
      'final recheck finds no decision',
      'empty',
      'The review history could not be confirmed again during the check (No recent review decision from main), so decision run 3 is no longer confirmed as the latest record.',
      'decision run 3',
    ],
  ])('gives only the neutral unconfirmed step when the %s', (_case, when, explanation, run) => {
    const { observe, publish, api, history, recordRun, base } = fixture();
    const incomplete = {
      total_count: 9,
      workflow_runs: Array.from({ length: 5 }, (_, index) =>
        recordRun(20 - index, base, { display_title: 'Review coverage for PR 8' }),
      ),
    };
    expect(observe('record', fresh).status).toBe(0);
    publish();
    if (when === 'history') api(history, incomplete);
    if (when === 'recheck') api(history + '.next', incomplete);
    if (when === 'empty') api(history + '.next', { total_count: 0, workflow_runs: [] });
    const result = observe('handoff');
    expectNotReady(result, unreadableNext(run));
    for (const text of [result.summary, result.stdout]) {
      expect(text).toContain(explanation);
      for (const replacement of [
        'Record a new review decision',
        'Record one with Observe review coverage',
        'Record a fresh',
        'record its actual decision',
        'recorded none',
      ])
        expect(text).not.toContain(replacement);
    }
  });

  it('refuses a primary pass when the plan requires a second reviewer', () => {
    const { observe, publish, writeDecision } = fixture({ risk: true });
    writeDecision();
    publish();
    expect(expectNotReady(observe('handoff'))).toContain('The second reviewer is still required.');
  });

  it('refuses when the head, main or the decision changes during the check', () => {
    const { observe, publish, api, pullRequestAt, original, base, head } = fixture();
    expect(observe('record', fresh).status).toBe(0);
    publish();
    expectReady(observe('handoff'));

    const moved = 'e'.repeat(40);
    api('pulls/7.next', {
      node_id: 'PR_7',
      created_at: '2026-01-01T00:00:00Z',
      state: 'open',
      merged: false,
      draft: false,
      labels: [],
      user: { login: 'operator' },
      head: { sha: moved, repo: { id: 1 } },
      base: { ref: 'main', repo: { id: 1 } },
    });
    expect(expectNotReady(observe('handoff'), unreadableNext('decision run 3'))).toContain(
      `PR 7 moved from ${head} to ${moved} during the check, so the comparison for PR 7 cannot be confirmed.`,
    );
    pullRequestAt(head);
    expectReady(observe('handoff'));

    publish('afterRead');
    const changed = expectNotReady(
      observe('handoff'),
      'run this check again so it reads the latest decision. Do not record another decision meanwhile.',
    );
    expect(changed).toContain(
      'The review decision changed during the check: the latest decision for PR 7 is now decision run 4, not decision run 3 that was read.',
    );
    expect(changed).toContain(
      `recorded ${base}..${head}, decision run 3, PR CI run 2, round 1, latest decision run now 4. Next step`,
    );

    api('commits/main', { sha: original });
    expect(expectNotReady(observe('handoff'), unreadableNext('decision run 4'))).toContain(
      `Main moved from ${base} to ${original} when the check started, so the comparison for PR 7 cannot be confirmed.`,
    );
  });

  it('reports the private proof requirement without the proof, and leaves no decision behind', () => {
    const { observe, publish, decisionFile } = fixture({ fix: true });
    expect(observe('record', fresh).status).toBe(0);
    publish();
    rmSync(decisionFile);
    const secret = 'private-fix-proof-sentinel';
    const result = observe('handoff', { STENDAR_REVIEW_FIX_PROOF: secret });
    expect(expectReady(result)).toContain('PR fix proof requires a separate private check.');
    expect(result.stdout + result.stderr + result.summary).not.toContain(secret);
    expect(existsSync(decisionFile)).toBe(false);
  });
});
