import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { isolatedChildEnvironment } from '../../tests/isolated-home.ts';
import { parseDecision } from './review-decision.ts';
import { enforcementFile } from './review-enforcement.ts';
import { stopCoverage } from './review-coverage.ts';
import { reviewGitText } from './review-git.ts';
import { planChange } from './review-plan.ts';

function fixture({
  overlap = false,
  fix = false,
  risk = false,
  mode = 'advisory' as 'advisory' | 'enforced',
} = {}) {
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
  write(join(repo, 'pnpm-workspace.yaml'), "packages:\n  - 'control'\n  - 'docs'\n  - 'notes'\n");
  for (const name of ['control', 'docs', 'notes'])
    write(join(repo, name, 'package.json'), `{"name":"@fixture/${name}","private":true}`);
  write(
    join(repo, 'scripts/security/policy-root.json'),
    '{"version":1,"protectedPaths":["scripts/security/**"]}',
  );
  write(
    join(repo, 'scripts/ci/modules.json'),
    JSON.stringify({
      modules: [
        { id: 'docs', roots: ['docs'] },
        { id: 'notes', roots: ['notes'] },
        { id: 'control-actions', roots: ['src/orders'], moneyPath: true },
        { id: 'control', roots: ['control'], moneyPath: true },
        { id: 'root', roots: ['package.json', 'pnpm-workspace.yaml', 'scripts'] },
      ],
    }),
  );
  write(join(repo, enforcementFile), JSON.stringify({ version: 1, mode }) + '\n');
  git('init', '-q');
  const original = commit('scripts/ci/review-plan.ts', 'planner');
  const guide = risk
    ? 'control/src/authority/demo.ts'
    : fix
      ? 'docs/src/demo.ts'
      : 'docs/src/content/docs/reference/demo.md';
  const guideText = guide.endsWith('.ts') ? 'export const guide = 1;\n' : 'guide';
  const reviewed = commit(guide, guideText, fix ? 'fix(docs): correct the example' : 'guide');
  git('switch', '--detach', original);
  const base = commit(overlap ? guide : 'notes/formatting.md', 'target');
  git('switch', '--detach', reviewed);
  if (!overlap) git('merge', '--no-ff', '-m', 'refresh', base);
  const head = git('rev-parse', 'HEAD');

  const api = (path: string, data: unknown) =>
    write(join(root, path + '.response'), JSON.stringify(data));
  const withhold = (path: string) => rmSync(join(root, path + '.response'));
  const answerText = (path: string, text: string) => write(join(root, path + '.response'), text);
  writeFileSync(
    join(root, 'gh'),
    `#!/bin/sh
[ "$1 $2 $3" = 'api --method GET' ] || exit 1
cd .. || exit 1
path="\${4#repos/org/app/}"
cat "$path.response" || exit 1
if [ "$path" = commits/main ] && [ -d after-main ]; then cp -R after-main/. . || exit 1; fi
if [ -f "$path.once.response" ]; then rm "$path.response"; fi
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
    status: 'completed',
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
  function plan(id: number, base: string, head: string, change: Record<string, unknown> = {}) {
    write(
      join(root, 'stendar-review-plan.json'),
      JSON.stringify({ ...planChange({ repo, base, head }), ...change }),
    );
    upload(id, 'stendar-review-plan');
  }
  function ci(id: number, base: string, head: string) {
    ciRun(id, head);
    plan(id, base, head);
  }
  ci(1, original, reviewed);
  ci(2, base, head);
  api('commits/main', { sha: base });
  api('collaborators/operator/permission', { permission: 'write' });
  const reviews = 'pulls/7/reviews?per_page=100';
  const approval = {
    id: 41,
    state: 'APPROVED',
    author_association: 'MEMBER',
    user: { login: 'maintainer', type: 'User' },
  };
  api('collaborators/maintainer/permission', { permission: 'maintain' });
  function pullRequestAt(sha: string) {
    api(reviews, [{ ...approval, commit_id: sha }]);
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
      statuses: [{ id: 1, context: 'ci', state: 'success' }],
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
  function running() {
    return recordRun(9, base, { status: 'in_progress', conclusion: null });
  }
  function publishRuns(...runs: ReturnType<typeof recordRun>[]) {
    api(history, { total_count: runs.length, workflow_runs: runs });
    const [latest] = runs;
    if (latest?.conclusion === 'success') upload(latest.id, 'review-decision');
  }
  function advance() {
    git('switch', '--detach', base);
    const next = commit('notes/later.md', 'later');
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
    const listed = [running(), ...newer, recordRun(3, recordedAt)] as { run_number: number }[];
    api(history, {
      total_count: listed.length,
      workflow_runs: listed.toSorted((a, b) => b.run_number - a.run_number),
    });
    upload(3, 'review-decision');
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
    root,
    git,
    commit,
    ci,
    publishEarlier,
    publishOriginal: (round = 1, goAhead?: string) =>
      publishEarlier({
        pullRequest: 7,
        base: original,
        head: reviewed,
        prRun: 1,
        verdict: 'primary-ready',
        round,
        goAhead,
      }),
    approval,
    reviews,
    observe,
    refuse,
    recorded: () => parseDecision(JSON.parse(readFileSync(decisionFile, 'utf8'))),
    decisionFile,
    writeDecision,
    recordRun,
    running,
    publishRuns,
    advance,
    original,
    reviewed,
    base,
    head,
    api,
    withhold,
    answerText,
    history,
    publish,
    publishCarry,
    ciRun,
    plan,
    pullRequestAt,
    checksPass,
  };
}

describe('review coverage observer', { timeout: 30_000 }, () => {
  it.each([false, true])(
    'reports both comparisons and private proof requirements at record and admission (fix %s)',
    (fix) => {
      const context = fixture({ fix });
      const { observe, original, reviewed, base, head, publish, publishOriginal } = context;
      publishOriginal();
      context.withhold(context.reviews);
      for (const phase of ['record', 'admission']) {
        const result = observe(phase);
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
    const { observe, refuse, publish, recorded, publishOriginal } = fixture();
    const goAhead = 'A maintainer gave the go-ahead for this extra round';
    publishOriginal(7, goAhead);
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

  it('distinguishes a first-attempt success from a rerun for the same PR head', () => {
    const { observe, refuse, ciRun, head, publishOriginal } = fixture();
    publishOriginal();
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

  it.each([
    [
      'a newer row has a blank title',
      { display_title: ' ' },
      'a run on page 1 has no valid id, number or title',
    ],
    [
      'a newer row has no branch',
      { head_branch: null },
      'run 4 is listed without main as its branch',
    ],
    [
      'a newer row says it is unfinished yet succeeded',
      { status: 'in_progress' },
      'run 4 is listed with a state it cannot confirm (in_progress, success)',
    ],
  ])('refuses admission without selecting an older pass when %s', (_case, change, reason) => {
    const { observe, refuse, publishRuns, recordRun, api, history, base } = fixture();
    expect(observe('record', { REVIEW_REVIEWED_RUN: '' }).status).toBe(0);
    publishRuns(recordRun(3, base));
    api(history, {
      total_count: 2,
      workflow_runs: [recordRun(4, base, change), recordRun(3, base)],
    });
    const refused = refuse('admission');
    expect(refused).toContain('Review history could not be confirmed: ' + reason);
    expect(refused).not.toContain('No recent review decision');
  });

  it('refuses admission without selecting an older pass when the page lists fewer runs than GitHub counts', () => {
    const { observe, refuse, publishRuns, recordRun, api, history, base } = fixture();
    expect(observe('record', { REVIEW_REVIEWED_RUN: '' }).status).toBe(0);
    publishRuns(recordRun(3, base));
    api(history, { total_count: 2, workflow_runs: [recordRun(3, base)] });
    expect(refuse('admission')).toContain(
      'Review history could not be confirmed: page 1 lists 1 of the 2 runs GitHub counts for it',
    );
  });

  it('keeps admission unconfirmed, not changed, when history regresses to an older run during the check', () => {
    const { observe, refuse, publishRuns, recordRun, api, history, base } = fixture();
    expect(observe('record', { REVIEW_REVIEWED_RUN: '' }).status).toBe(0);
    publishRuns(recordRun(4, base), recordRun(3, base));
    api(history + '.next', { total_count: 1, workflow_runs: [recordRun(3, base)] });
    const refused = refuse('admission');
    expect(refused).toContain(
      'Review history could not be confirmed again during the check: it lists run 3 in place of decision run 4, and run 3 was not recorded after it',
    );
    expect(refused).not.toContain('decision changed');
  });

  it.each([
    ['lists no decision', [], 'it lists no decision where it listed decision run 4'],
    [
      'lists the same run with another actor',
      [{ actor: { login: 'someone-else' } }],
      'it lists decision run 4 again with different details',
    ],
  ])(
    'keeps admission unconfirmed, not changed, when the history %s during the check',
    (_case, changes, fact) => {
      const { observe, refuse, publishRuns, recordRun, api, history, base } = fixture();
      expect(observe('record', { REVIEW_REVIEWED_RUN: '' }).status).toBe(0);
      publishRuns(recordRun(4, base));
      api(history + '.next', {
        total_count: changes.length,
        workflow_runs: changes.map((change) => recordRun(4, base, change)),
      });
      const refused = refuse('admission');
      expect(refused).toContain(
        `Review history could not be confirmed again during the check: ${fact}`,
      );
      expect(refused).not.toContain('decision changed');
    },
  );

  it('names the admission reason when a required check has not passed at the reviewed head', () => {
    const { observe, refuse, publish, api, head } = fixture();
    const recorded = observe('record', { REVIEW_REVIEWED_RUN: '' });
    expect(recorded.status, recorded.stderr).toBe(0);
    publish();
    api(`commits/${head}/status?per_page=100&page=1`, {
      total_count: 1,
      statuses: [{ id: 1, context: 'ci', state: 'pending' }],
    });
    expect(refuse('admission')).toContain(
      `PR admission requirements are not met: required check ci has not passed at ${head}`,
    );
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

    describe.each(['carry', 'refresh'] as const)('%s at recording', (kind) => {
      it.each(['base', 'head', 'unavailable', 'unchanged'])(
        'checks the original comparison of a carried predecessor after the final main read: %s',
        (change) => {
          const context = fixture();
          const { api, base, head, ci, original, reviewed, root, publishEarlier, decisionFile } =
            context;
          const current = mergeMainAgain(context);
          if (change === 'base' || change === 'head') {
            ci(1, change === 'base' ? base : original, change === 'head' ? head : reviewed);
            cpSync(join(root, 'actions'), join(root, 'after-main/actions'), { recursive: true });
            ci(1, original, reviewed);
          }
          if (change === 'unavailable')
            api('after-main/actions/runs/1/artifacts?name=stendar-review-plan', {
              total_count: 0,
              artifacts: [],
            });
          publishEarlier({ ...last, base, head, prRun: 2, reviewedRun: 1 }, [], base);
          rmSync(decisionFile);
          const result = context.observe(
            'record',
            kind === 'carry' ? { ...current, REVIEW_ROUND: '3' } : refresh(reviewed, current),
          );
          if (change === 'unchanged') {
            expect(result.status, result.stderr).toBe(0);
            expect(context.recorded()).toMatchObject({
              base: current.REVIEW_BASE,
              head: current.REVIEW_HEAD,
              prRun: 6,
              round: 3,
              ...(kind === 'carry' ? { reviewedRun: 1 } : { refreshOf: reviewed }),
            });
          } else {
            expect(result.status, result.stderr).toBe(1);
            expect(result.stderr).toContain(
              change === 'unavailable' ? 'artifact' : 'changed during recording',
            );
            expect(existsSync(decisionFile)).toBe(false);
          }
        },
      );

      it.each(['retried', 'superseded', 'unavailable', 'changed', 'unchanged'])(
        'checks a predecessor that is %s after the final main read',
        (change) => {
          const {
            api,
            history,
            publishOriginal,
            publishRuns,
            root,
            recordRun,
            original,
            running,
            observe,
            reviewed,
            decisionFile,
            recorded,
          } = fixture();
          if (change === 'changed') {
            publishOriginal(2);
            cpSync(join(root, 'actions'), join(root, 'after-main/actions'), { recursive: true });
          }
          if (change === 'superseded') {
            publishOriginal(3);
            publishRuns(recordRun(4, original));
          }
          publishOriginal(3);
          rmSync(decisionFile);
          const prior = recordRun(3, original, { run_attempt: change === 'retried' ? 2 : 1 });
          const earlier = change === 'superseded' ? [recordRun(4, original), prior] : [prior];
          const runs = [running(), ...earlier];
          api('after-main/' + history, { total_count: runs.length, workflow_runs: runs });
          if (change === 'unavailable')
            api('after-main/actions/runs/3/artifacts?name=review-decision', {
              total_count: 0,
              artifacts: [],
            });
          const result = observe(
            'record',
            kind === 'carry' ? { REVIEW_ROUND: '3' } : refresh(reviewed),
          );
          if (change === 'unchanged') {
            expect(result.status, result.stderr).toBe(0);
            expect(recorded()).toMatchObject(
              kind === 'carry' ? { reviewedRun: 1, round: 3 } : { refreshOf: reviewed, round: 3 },
            );
          } else {
            expect(result.status, result.stderr).toBe(1);
            expect(existsSync(decisionFile)).toBe(false);
          }
        },
      );
    });

    it('refuses a counted review if approval is withdrawn after the final main read', () => {
      const { api, reviews, observe, decisionFile } = fixture();
      api('after-main/' + reviews, []);
      const result = observe('record', { REVIEW_REVIEWED_RUN: '' });
      expect(result.status, result.stderr).toBe(1);
      expect(result.stderr).toContain('approval');
      expect(existsSync(decisionFile)).toBe(false);
    });

    it('records a ready review of a clean merge of main at the same round, with no go-ahead', () => {
      const context = fixture();
      const { observe, publishEarlier, publish, recorded, original, reviewed, base, head } =
        context;
      context.withhold(context.reviews);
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

    it('records a refresh-only round again, as when its group is reviewed later', () => {
      const { observe, publishEarlier, original, reviewed, base, head } = fixture();
      const recorded = { ...last, prRun: 2, base, head, refreshOf: reviewed };
      publishEarlier(recorded, [], base);
      const again = observe('record', refresh(reviewed));
      expect(again.status, again.stderr).toBe(0);
      publishEarlier({ ...recorded, base: original }, [], original);
      expect(observe('record', refresh(reviewed)).status).toBe(1);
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
      const next = commit('notes/later.md', 'later');
      git('switch', '--detach', head);
      git('merge', '--no-ff', '-m', 'refresh again', next);
      const again = git('rev-parse', 'HEAD');
      ci(6, next, again);
      api('commits/main', { sha: next });
      pullRequestAt(again);
      api(`commits/${again}/status?per_page=100&page=1`, {
        total_count: 1,
        statuses: [{ id: 1, context: 'ci', state: 'success' }],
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
        const next = commit('notes/later.md', 'later');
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
      publishEarlier(ready, [recordRun(6, base, { status: 'in_progress', conclusion: null })]);
      expect(refuse('record', refresh(reviewed))).toContain('still being recorded');
      publishEarlier(ready, [recordRun(5, base, { conclusion: 'failure' })]);
      const stderr = refuse('record', refresh(reviewed));
      expect(stderr).toContain('newest earlier decision run for PR 7 did not succeed');
      expect(stderr).toContain('so this round counts toward the limit');
      publishEarlier(ready, [recordRun(2, base, { conclusion: 'failure' })]);
      const result = observe('record', refresh(reviewed));
      expect(result.status, result.stderr).toBe(0);
    });

    it.each([
      ['a newer row has a blank title', 'has no valid id, number or title'],
      ['an older row for this PR has a state GitHub does not use', 'state it cannot confirm'],
      ['the page lists fewer runs than GitHub counts', 'of the 4 runs GitHub counts'],
      ['the runs are listed oldest first', 'not in a single newest-first order'],
    ] as const)(
      'never treats a round as refresh-only from history it cannot confirm when %s',
      (change, fact) => {
        const { refuse, api, publishEarlier, recordRun, running, original, reviewed, base } =
          fixture();
        publishEarlier({ ...last, base: original, head: reviewed });
        const decision = recordRun(3, original);
        const listings = {
          'a newer row has a blank title': [
            running(),
            { ...decision, id: 5, run_number: 5, display_title: ' ' },
            decision,
          ],
          'an older row for this PR has a state GitHub does not use': [
            running(),
            decision,
            recordRun(2, base, { conclusion: 'mystery' }),
          ],
          'the page lists fewer runs than GitHub counts': [running(), decision],
          'the runs are listed oldest first': [decision, running()],
        };
        const runs = listings[change];
        api(
          'actions/workflows/review-coverage.yml/runs?event=workflow_dispatch&branch=main&per_page=100',
          {
            total_count:
              change === 'the page lists fewer runs than GitHub counts' ? 4 : runs.length,
            workflow_runs: runs,
          },
        );
        const stderr = refuse('record', refresh(reviewed));
        expect(stderr).toContain('Review history could not be confirmed');
        expect(stderr).toContain(fact);
        expect(stderr).not.toContain('not counted');
      },
    );

    it('refuses to relabel a rejected refresh as a counted review without independent approval', () => {
      const {
        observe,
        api,
        history,
        running,
        recordRun,
        reviewed,
        head,
        base,
        approval,
        reviews,
        decisionFile,
      } = fixture();
      api(history, { total_count: 1, workflow_runs: [running()] });
      api(reviews, []);
      const request = refresh(reviewed);
      expect(observe('record', request).stderr).toContain('No earlier decision');
      api(history, {
        total_count: 2,
        workflow_runs: [running(), recordRun(8, base, { conclusion: 'failure' })],
      });
      const counted = { ...request, REVIEW_REFRESH_OF: '' };
      expect(observe('record', counted).status).toBe(1);
      expect(observe('record', { ...counted, REVIEW_REVIEWED_RUN: '2' }).status).toBe(1);
      expect(observe('record', { ...counted, REVIEW_REVIEWED_RUN: '1' }).status).toBe(1);
      expect(existsSync(decisionFile)).toBe(false);
      api(reviews, [{ ...approval, commit_id: head }]);
      const result = observe('record', counted);
      expect(result.status, result.stderr).toBe(0);
    });

    it.each([
      ['absent', 'No earlier decision'],
      ['held', 'is hold, not ready'],
      ['unfinished', 'still being recorded'],
      ['different head', 'covers head'],
      ['unsuccessful', 'did not succeed'],
      ['wrong round', 'keeps round 2'],
      ['different base', 'covers a different base'],
      ['ready', ''],
    ])('checks the %s predecessor when only the base changes', (prior, reason) => {
      const {
        git,
        base,
        head,
        ci,
        api,
        recordRun,
        publishEarlier,
        running,
        history,
        observe,
        decisionFile,
        original,
        reviewed,
        recorded,
      } = fixture();
      git('switch', '--detach', base);
      git('commit', '--allow-empty', '-qm', 'advance main');
      const next = git('rev-parse', 'HEAD');
      ci(8, next, head);
      api('commits/main', { sha: next });
      const request = {
        GITHUB_SHA: next,
        REVIEW_BASE: next,
        REVIEW_REVIEWED_RUN: '2',
        REVIEW_PR_RUN: '8',
      };
      const current = { ...running(), head_sha: next };
      const previous = prior === 'different base' ? original : base;
      if (prior !== 'absent') {
        publishEarlier(
          {
            ...last,
            base: previous,
            head: prior === 'different head' ? reviewed : head,
            prRun: 2,
            round: prior === 'wrong round' ? 2 : 1,
            verdict: prior === 'held' ? 'hold' : 'primary-ready',
          },
          [],
          previous,
        );
        rmSync(decisionFile);
      }
      const older = recordRun(
        3,
        previous,
        prior === 'unfinished'
          ? { status: 'in_progress', conclusion: null }
          : prior === 'unsuccessful'
            ? { conclusion: 'failure' }
            : {},
      );
      const runs = prior === 'absent' ? [current] : [current, older];
      api(history, { total_count: runs.length, workflow_runs: runs });
      const result = observe('record', request);
      if (prior === 'ready') {
        expect(result.status, result.stderr).toBe(0);
        expect(recorded()).toMatchObject({ base: next, head, reviewedRun: 2, round: 1 });
      } else {
        expect(result.stderr).toContain(reason);
        expect(result.status).toBe(1);
        expect(existsSync(decisionFile)).toBe(false);
        expect(result.stderr).not.toMatch(/counts toward the limit|next round number|refresh-only/);
        expect(result.stderr).toContain('carry');
        if (prior !== 'unfinished') expect(result.stderr).toContain('valid evidence');
      }
    });

    it.each(['rev-list --first-parent', 'merge-base --is-ancestor', 'merge-tree --write-tree'])(
      'refuses a counted review when Git cannot run %s',
      (command) => {
        const { observe, api, reviews, decisionFile, root } = fixture();
        api(reviews, []);
        writeFileSync(
          join(root, 'git'),
          [
            '#!/bin/sh',
            `if [ "$1 $2" = '${command}' ]; then echo "${command}" > "\${0%/*}/failed-git"; exit 128; fi`,
            'PATH="${PATH#*:}" exec git "$@"',
          ].join('\n'),
          { mode: 0o700 },
        );
        const result = observe('record', { REVIEW_REVIEWED_RUN: '' });
        expect(readFileSync(join(root, 'failed-git'), 'utf8').trim()).toBe(command);
        expect(result.stderr).toContain('Unable to read Git or GitHub evidence');
        expect(result.status).toBe(1);
        expect(existsSync(decisionFile)).toBe(false);
      },
    );

    it('refuses incomplete history even after an otherwise valid approval', () => {
      const { observe, api, reviews, approval, head, decisionFile } = fixture();
      const approved = { ...approval, commit_id: head };
      for (const rows of [
        [approved, { state: 'CHANGES_REQUESTED' }],
        [approved, { state: 'DISMISSED', commit_id: 'broken' }],
        [approved, null],
        [approved, { commit_id: head }],
        [approved, { commit_id: head, state: 'UNKNOWN' }],
        Array.from({ length: 100 }, () => approved),
        { reviews: [approved] },
      ]) {
        api(reviews, rows);
        const result = observe('record', { REVIEW_REVIEWED_RUN: '' });
        expect(result.stderr).toContain('Cannot confirm the complete list of approvals');
        expect(result.status).toBe(1);
        expect(existsSync(decisionFile)).toBe(false);
      }
      api(reviews, [approved, { state: 'COMMENTED', commit_id: head }]);
      const accepted = observe('record', { REVIEW_REVIEWED_RUN: '' });
      expect(accepted.status, accepted.stderr).toBe(0);
    });

    it.each([
      'approval dismissed',
      'changes requested',
      'replacement approval',
      'changed approver',
      'missing approval ID',
      'write access withdrawn',
      'reviews unavailable',
      'permission unavailable',
    ])('refuses a counted review when confirming approval with %s', (change) => {
      const { observe, api, reviews, approval, head, decisionFile } = fixture();
      const approved = { ...approval, commit_id: head };
      const permissionPath = 'collaborators/maintainer/permission';
      if (change === 'approval dismissed')
        api(reviews + '.next', [{ ...approved, state: 'DISMISSED' }]);
      if (change === 'changes requested')
        api(reviews + '.next', [approved, { id: 42, state: 'CHANGES_REQUESTED', commit_id: head }]);
      if (change === 'replacement approval') api(reviews + '.next', [{ ...approved, id: 42 }]);
      if (change === 'changed approver') {
        api('collaborators/another/permission', { permission: 'write' });
        api(reviews + '.next', [{ ...approved, user: { login: 'another', type: 'User' } }]);
      }
      if (change === 'missing approval ID') api(reviews, [{ ...approved, id: null }]);
      if (change === 'write access withdrawn')
        api(permissionPath + '.next', { permission: 'read' });
      if (change === 'reviews unavailable') api(reviews + '.once', true);
      if (change === 'permission unavailable') api(permissionPath + '.once', true);
      const result = observe('record', { REVIEW_REVIEWED_RUN: '' });
      expect(result.status, result.stderr).toBe(1);
      expect(existsSync(decisionFile)).toBe(false);
      expect(result.stderr).toContain(
        change.endsWith('unavailable') ? 'Unable to read Git or GitHub evidence' : 'approval',
      );
    });

    it('records a counted review when only a comment follows the approval during confirmation', () => {
      const { observe, api, reviews, approval, head, recorded } = fixture();
      api(reviews + '.next', [
        { ...approval, commit_id: head },
        { id: 42, state: 'COMMENTED', commit_id: head },
      ]);
      const result = observe('record', { REVIEW_REVIEWED_RUN: '' });
      expect(result.status, result.stderr).toBe(0);
      expect(recorded()).toMatchObject({ head, verdict: 'primary-ready' });
    });

    it('rejects stale, withdrawn and self approvals of a clean main merge', () => {
      const { observe, api, reviews, approval, head, reviewed, decisionFile } = fixture();
      const request = { REVIEW_REVIEWED_RUN: '' };
      const approved = { ...approval, commit_id: head };
      const reject = () => {
        const result = observe('record', request);
        expect(result.stderr).toContain('needs independent maintainer approval on that commit');
        expect(result.status).toBe(1);
        expect(existsSync(decisionFile)).toBe(false);
      };
      api('collaborators/OPERATOR/permission', { permission: 'write' });
      for (const change of [
        { commit_id: reviewed },
        { state: 'DISMISSED' },
        { user: { login: 'OPERATOR', type: 'User' } },
        { author_association: 'NONE' },
        { user: { login: 'maintainer', type: 'Bot' } },
      ]) {
        api(reviews, [{ ...approved, ...change }]);
        reject();
      }
      api(reviews, [approved, { ...approved, state: 'CHANGES_REQUESTED' }]);
      reject();
      api(reviews, [approved]);
      api('collaborators/maintainer/permission', { permission: 'read' });
      reject();
      api('collaborators/maintainer/permission', { permission: 'write' });
      const accepted = observe('record', request);
      expect(accepted.status, accepted.stderr).toBe(0);
    });

    it('allows an ordinary review on a topic commit without a main merge', () => {
      const { observe, api, reviews, commit, ci, base, pullRequestAt, checksPass } = fixture();
      const sha = commit('docs/later.md', 'corrected');
      ci(8, base, sha);
      pullRequestAt(sha);
      checksPass(sha);
      api(reviews, []);
      const result = observe('record', {
        REVIEW_HEAD: sha,
        REVIEW_PR_RUN: '8',
        REVIEW_REVIEWED_RUN: '',
      });
      expect(result.status, result.stderr).toBe(0);
    });

    it('allows a counted review of an actual conflict resolution', () => {
      const { git, observe, api, reviews, commit, ci, base, pullRequestAt, checksPass, recorded } =
        fixture({ overlap: true });
      expect(() => git('merge', '--no-ff', '-m', 'refresh', base)).toThrow();
      expect(git('rev-parse', 'MERGE_HEAD')).toBe(base);
      const sha = commit('docs/src/content/docs/reference/demo.md', 'resolved');
      ci(8, base, sha);
      pullRequestAt(sha);
      checksPass(sha);
      api(reviews, []);
      const result = observe('record', {
        REVIEW_HEAD: sha,
        REVIEW_PR_RUN: '8',
        REVIEW_REVIEWED_RUN: '',
      });
      expect(result.status, result.stderr).toBe(0);
      expect(recorded()).toMatchObject({ base, head: sha, round: 1 });
    });

    it('needs an earlier decision before a round can be refresh-only', () => {
      const { refuse, api, running, reviewed } = fixture();
      api(
        'actions/workflows/review-coverage.yml/runs?event=workflow_dispatch&branch=main&per_page=100',
        { total_count: 1, workflow_runs: [running()] },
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
  const modes = ['advisory', 'enforced'] as const;
  const waitNext = (head: string) =>
    `wait for the required checks still running at ${head} to finish, then run this check again for that head. Its review coverage was confirmed, so do not record a new decision or review PR 7 again for this.`;
  const blockedNext =
    'do not hand off or queue PR 7. Resolve the admission reasons above, then run this check again. They do not show that PR 7 needs a new review decision.';
  const holdNext =
    'do not hand off or queue PR 7. Its latest review decision is a hold, which stays in force until the hold is resolved and a new decision replaces it. Resolve the hold, then run this check again.';
  function expectNoRecordAdvice(result: ReturnType<ReturnType<typeof fixture>['observe']>) {
    for (const text of [result.summary, result.stdout])
      for (const advice of ['record its actual decision', 'Record a fresh', 'Record one with'])
        expect(text).not.toContain(advice);
  }
  function setCheck(api: ReturnType<typeof fixture>['api'], head: string, state: string) {
    api(`commits/${head}/status?per_page=100&page=1`, {
      total_count: 1,
      statuses: [{ id: 1, context: 'ci', state }],
    });
  }
  const unconfirmed = 'Review coverage could not be confirmed.';
  const confirmed = 'Review coverage was confirmed.';
  function expectNotReady(
    result: ReturnType<ReturnType<typeof fixture>['observe']>,
    next = `do not hand off or queue PR 7. ${recordNext}`,
    coverage = unconfirmed,
  ) {
    expect(result.status).toBe(1);
    expect(result.summary).toContain(`Observation only. Not ready to hand off: ${coverage} `);
    expect(result.summary).not.toContain('Observation only. Ready to hand off');
    const annotated = `::error title=Not ready to hand off::Not ready to hand off: ${coverage} `;
    expect(result.stdout.slice(0, annotated.length)).toBe(annotated);
    for (const text of [result.summary, result.stdout])
      expect(text).not.toContain(coverage === confirmed ? unconfirmed : confirmed);
    expect(result.summary).toContain(`Next step: ${next}`);
    expect(result.stdout).toContain(`Next step: ${next}`);
    return result.summary;
  }

  it('rejects a superseded decision even when the latest decision passes at identical commits', () => {
    const { observe, publishRuns, recordRun, base } = fixture();
    expect(observe('record', fresh).status).toBe(0);
    publishRuns(recordRun(3, base));
    const stopped = expectNotReady(
      observe('handoff', { REVIEW_EXPECTED_DECISION: '2' }),
      'run this check again so it reads the latest decision. Do not record another decision meanwhile.',
    );
    expect(stopped).toContain('Expected decision run 2 for PR 7, but the latest decision is run 3');
    expectReady(observe('handoff', { REVIEW_EXPECTED_DECISION: '3' }));
  });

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

  it.each(modes)(
    'asks for a new decision when the recorded decision names a CI run that plans another comparison in %s mode',
    (mode) => {
      const { observe, publish, writeDecision } = fixture({ mode });
      writeDecision({ prRun: 1 });
      publish();
      expect(expectNotReady(observe('handoff'))).toContain(
        'The current PR plan does not cover the requested base and head.',
      );
    },
  );

  it.each(modes.flatMap((mode) => [[mode, 'success'] as const, [mode, 'pending'] as const]))(
    'puts an active hold ahead of everything else in %s mode while the required check is %s',
    (mode, state) => {
      const { observe, publish, writeDecision, api, head } = fixture({ mode });
      writeDecision({ verdict: 'hold' });
      publish();
      setCheck(api, head, state);
      const result = observe('handoff');
      expect(expectNotReady(result, holdNext)).toContain(
        mode === 'advisory'
          ? `Not ready to hand off: ${unconfirmed} Review is on hold.`
          : `Not ready to hand off: ${unconfirmed} Review of PR 7 is on hold. A hold stays in force until a new decision replaces it, and an emergency exception does not lift it.`,
      );
      expect(result.summary).not.toContain('admission requirements');
    },
  );

  it.each(modes)(
    'keeps an active hold ahead of a refused CI run in %s mode, in both outputs',
    (mode) => {
      const { observe, publish, writeDecision } = fixture({ mode });
      writeDecision({ verdict: 'hold', prRun: 1 });
      publish();
      const result = observe('handoff');
      expect(expectNotReady(result, holdNext)).toContain(
        mode === 'advisory'
          ? `Not ready to hand off: ${unconfirmed} Review is on hold.`
          : `Not ready to hand off: ${unconfirmed} Review of PR 7 is on hold.`,
      );
      expect(result.summary + result.stdout).not.toContain('does not cover');
    },
  );

  it.each(modes)(
    'asks the operator to wait while required CI is pending in %s mode, then hands off the same decision once it passes',
    (mode) => {
      const { observe, publish, api, base, head, decisionFile } = fixture({ mode });
      expect(observe('record', fresh).status).toBe(0);
      publish();
      rmSync(decisionFile);
      const recorded = `recorded ${base}..${head}, decision run 3, PR CI run 2, round 1.`;

      setCheck(api, head, 'pending');
      const waiting = observe('handoff');
      expect(expectNotReady(waiting, waitNext(head), confirmed)).toContain(
        `Not ready to hand off: ${confirmed} PR admission requirements are not met: required check ci has not passed at ${head}; wait for it to succeed, or fix the change and review the new head. Repository org/app, PR 7, expected ${base}..${head}, ${recorded} Next step`,
      );
      expectNoRecordAdvice(waiting);

      setCheck(api, head, 'success');
      expect(expectReady(observe('handoff'))).toContain(
        `${recorded} Next step: hand off PR 7 at ${head}, and whoever queues it runs this check again just before queueing.`,
      );
      expect(existsSync(decisionFile)).toBe(false);
    },
  );

  it.each(modes)(
    'confirms the review before advising a wait for pending CI in %s mode, so a missing second review comes first',
    (mode) => {
      const { observe, publish, writeDecision, api, head } = fixture({ risk: true, mode });
      writeDecision();
      publish();
      setCheck(api, head, 'pending');
      const result = observe('handoff');
      expect(expectNotReady(result)).toContain('The second reviewer is still required.');
      expect(result.summary).not.toContain('admission requirements');
    },
  );

  it.each(modes)(
    'reads the history again before advising a wait for pending CI in %s mode, so a newer decision comes first',
    (mode) => {
      const { observe, publish, api, head } = fixture({ mode });
      expect(observe('record', fresh).status).toBe(0);
      publish();
      publish('afterRead');
      setCheck(api, head, 'pending');
      const result = observe('handoff');
      expectNotReady(
        result,
        'run this check again so it reads the latest decision. Do not record another decision meanwhile.',
      );
      expect(result.summary).not.toContain('Its review coverage was confirmed');
    },
  );

  it.each(modes)(
    'names admission as the reason when a required check failed in %s mode',
    (mode) => {
      const { observe, publish, api, base, head } = fixture({ mode });
      expect(observe('record', fresh).status).toBe(0);
      publish();
      setCheck(api, head, 'failure');
      const result = observe('handoff');
      expect(expectNotReady(result, blockedNext, confirmed)).toContain(
        `recorded ${base}..${head}, decision run 3, PR CI run 2, round 1. Next step`,
      );
      expectNoRecordAdvice(result);
    },
  );

  describe('says the same about review coverage in the summary and the annotation for every stop', () => {
    type Stopped = ReturnType<ReturnType<typeof fixture>['observe']>;
    type Mode = (typeof modes)[number];
    const recorded = (mode: Mode) => {
      const setup = fixture({ mode });
      expect(setup.observe('record', fresh).status).toBe(0);
      setup.publish();
      return setup;
    };
    const pendingCheck = (mode: Mode) => {
      const { observe, api, head, decisionFile } = recorded(mode);
      rmSync(decisionFile);
      setCheck(api, head, 'pending');
      return observe('handoff');
    };
    const enforcedUnconfirmed = [
      'unconfirmed',
      'This does not show that PR 7 has no decision',
    ] as const;
    const stops: readonly (readonly [
      string,
      string,
      string,
      (mode: Mode) => Stopped,
      (readonly [string, string])?,
    ])[] = [
      [
        'admission',
        'a required check still pending',
        'wait for the required checks still running',
        pendingCheck,
      ],
      [
        'admission',
        'a required check that failed',
        'Resolve the admission reasons above',
        (mode) => {
          const { observe, api, head } = recorded(mode);
          setCheck(api, head, 'failure');
          return observe('handoff');
        },
      ],
      [
        'hold',
        'an active hold',
        'Resolve the hold, then run this check again',
        (mode) => {
          const { observe, publish, writeDecision } = fixture({ mode });
          writeDecision({ verdict: 'hold' });
          publish();
          return observe('handoff');
        },
      ],
      [
        'second-review',
        'a missing second review',
        'The second reviewer is still required',
        (mode) => {
          const { observe, publish, writeDecision } = fixture({ risk: true, mode });
          writeDecision();
          publish();
          return observe('handoff');
        },
      ],
      [
        'changed',
        'a decision recorded during the check',
        'so it reads the latest decision',
        (mode) => {
          const { observe, publish } = recorded(mode);
          publish('afterRead');
          return observe('handoff');
        },
      ],
      [
        'missing',
        'no recorded decision',
        'No recent review decision from main for PR 7',
        (mode) => {
          const { observe, publishRuns } = fixture({ mode });
          publishRuns();
          return observe('handoff');
        },
        enforcedUnconfirmed,
      ],
      [
        'unconfirmed',
        'an expired decision artifact',
        'This does not show that PR 7 has no decision',
        (mode) => {
          const { observe, api } = recorded(mode);
          api('actions/runs/3/artifacts?name=review-decision', {
            total_count: 1,
            artifacts: [
              {
                id: 3,
                name: 'review-decision',
                expired: true,
                workflow_run: { id: 3 },
                digest: 'x',
              },
            ],
          });
          return observe('handoff');
        },
      ],
      [
        'stale',
        'a decision left at the old comparison',
        'so the decision is stale',
        (mode) => {
          const { observe, publishRuns, recordRun, advance, base } = fixture({ mode });
          expect(observe('record', fresh).status).toBe(0);
          publishRuns(recordRun(3, base));
          return observe('handoff', at(advance()));
        },
        enforcedUnconfirmed,
      ],
      [
        'old-request',
        'a request for an old head',
        'Do not record a new decision for the old head',
        (mode) => {
          const { observe, publishRuns, recordRun, advance, base, head } = fixture({ mode });
          expect(observe('record', fresh).status).toBe(0);
          const refreshed = advance();
          expect(
            observe('record', {
              ...fresh,
              ...at(refreshed),
              REVIEW_BASE: refreshed.base,
              REVIEW_PR_RUN: '8',
            }).status,
          ).toBe(0);
          publishRuns(recordRun(4, refreshed.base), recordRun(3, base));
          return observe('handoff', { GITHUB_SHA: refreshed.base, REVIEW_HEAD: head });
        },
        enforcedUnconfirmed,
      ],
      [
        'mismatch',
        'neither the request nor the decision current',
        'Confirm its current comparison',
        (mode) => {
          const { observe, publishRuns, recordRun, advance, base, head } = fixture({ mode });
          expect(observe('record', fresh).status).toBe(0);
          publishRuns(recordRun(3, base));
          return observe('handoff', { GITHUB_SHA: advance().base, REVIEW_HEAD: head });
        },
        enforcedUnconfirmed,
      ],
      [
        'other',
        'a CI run that plans another comparison',
        'The current PR plan does not cover the requested base and head',
        (mode) => {
          const { observe, publish, writeDecision } = fixture({ mode });
          writeDecision({ prRun: 1 });
          publish();
          return observe('handoff');
        },
      ],
    ];

    it('covers every kind of stop', () => {
      expect([...new Set(stops.map(([kind]) => kind))].sort()).toEqual(
        Object.keys(stopCoverage).sort(),
      );
    });

    it.each(
      modes.flatMap((mode) =>
        stops.map(([kind, name, said, run, enforced]) => {
          const [reached, text] = mode === 'enforced' && enforced ? enforced : [kind, said];
          return [mode, name, reached, text, run] as const;
        }),
      ),
    )('in %s mode for %s', (mode, _name, kind, said, run) => {
      const result = run(mode);
      expect(result.status, result.stderr).toBe(1);
      const [annotation, ...rest] = result.stdout.trimEnd().split('\n');
      expect(rest).toEqual([]);
      const prefix = '::error title=Not ready to hand off::';
      expect(annotation?.slice(0, prefix.length)).toBe(prefix);
      const text = (annotation ?? '')
        .slice(prefix.length)
        .replaceAll('%0A', '\n')
        .replaceAll('%0D', '\r')
        .replaceAll('%25', '%');
      expect(result.summary.trimEnd()).toBe(`Observation only. ${text}`);
      const coverage = kind === 'admission' ? confirmed : unconfirmed;
      expect(text.startsWith(`Not ready to hand off: ${coverage} `), text).toBe(true);
      expect(text).not.toContain(kind === 'admission' ? unconfirmed : confirmed);
      expect(text).toContain(said);
      if (kind === 'admission') expect(text).toContain('PR admission requirements are not met');
    });

    it.each(modes)('still refuses admission once the review is confirmed in %s mode', (mode) => {
      const { observe, api, head } = recorded(mode);
      setCheck(api, head, 'pending');
      expect(observe('admission').status).toBe(1);
      setCheck(api, head, 'success');
      expect(observe('admission').status).toBe(0);
    });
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

  it('keeps the decision unconfirmed when history regresses to an older run during the check, never calling it changed or newer', () => {
    const { observe, publishRuns, recordRun, api, history, base, head } = fixture();
    expect(observe('record', { ...fresh, REVIEW_ROUND: '2' }).status).toBe(0);
    publishRuns(recordRun(4, base), recordRun(3, base));
    api(history + '.next', { total_count: 1, workflow_runs: [recordRun(3, base)] });
    const result = observe('handoff');
    expectNotReady(result, unreadableNext('decision run 4'));
    for (const text of [result.summary, result.stdout]) {
      expect(text).toContain(
        'The review history could not be confirmed again during the check (it lists run 3 in place of decision run 4, and run 3 was not recorded after it), so decision run 4 is no longer confirmed as the latest record.',
      );
      expect(text).toContain(
        `recorded ${base}..${head}, decision run 4, PR CI run 2, round 2. Next step`,
      );
      expect(text).not.toContain('latest decision run now');
      expect(text).not.toContain('newer');
    }
  });

  it.each([
    ['another actor', { actor: { login: 'someone-else' } }],
    ['another number', { run_number: 5 }],
    ['another main commit', { head_sha: 'e'.repeat(40) }],
  ])(
    'keeps the decision unconfirmed when the history lists the same run again with %s',
    (_case, change) => {
      const { observe, publish, api, history, recordRun, base, head } = fixture();
      expect(observe('record', fresh).status).toBe(0);
      publish();
      api(history + '.next', { total_count: 1, workflow_runs: [recordRun(3, base, change)] });
      const result = observe('handoff');
      expectNotReady(result, unreadableNext('decision run 3'));
      for (const text of [result.summary, result.stdout]) {
        expect(text).toContain(
          'The review history could not be confirmed again during the check (it lists decision run 3 again with different details), so decision run 3 is no longer confirmed as the latest record.',
        );
        expect(text).toContain(
          `recorded ${base}..${head}, decision run 3, PR CI run 2, round 1. Next step`,
        );
        expect(text).not.toContain('latest decision run now');
      }
    },
  );

  it('never reports a different run with an older number as a newer or changed decision', () => {
    const { observe, publish, api, history, recordRun, base, head } = fixture();
    expect(observe('record', fresh).status).toBe(0);
    publish();
    api(history + '.next', {
      total_count: 1,
      workflow_runs: [recordRun(9, base, { run_number: 2 })],
    });
    const result = observe('handoff');
    expectNotReady(result, unreadableNext('decision run 3'));
    for (const text of [result.summary, result.stdout]) {
      expect(text).toContain(
        'The review history could not be confirmed again during the check (it lists run 9 in place of decision run 3, and run 9 was not recorded after it), so decision run 3 is no longer confirmed as the latest record.',
      );
      expect(text).toContain(
        `recorded ${base}..${head}, decision run 3, PR CI run 2, round 1. Next step`,
      );
      expect(text).not.toContain('latest decision run now');
      expect(text).not.toContain('newer');
    }
  });

  it('still reports a decision recorded after the one it read as changed', () => {
    const { observe, publishRuns, recordRun, api, history, base, head } = fixture();
    expect(observe('record', fresh).status).toBe(0);
    publishRuns(recordRun(3, base));
    api(history + '.next', {
      total_count: 2,
      workflow_runs: [recordRun(4, base), recordRun(3, base)],
    });
    const result = observe('handoff');
    expectNotReady(
      result,
      'run this check again so it reads the latest decision. Do not record another decision meanwhile.',
    );
    for (const text of [result.summary, result.stdout])
      expect(text).toContain(
        `recorded ${base}..${head}, decision run 3, PR CI run 2, round 1, latest decision run now 4. Next step`,
      );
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
      'first read lists fewer runs than GitHub counts',
      'history',
      'The review history for PR 7 could not be read or confirmed (Review history could not be confirmed: page 1 lists 5 of the 9 runs GitHub counts for it), so it is unknown whether PR 7 has a current decision.',
      'the decision run',
    ],
    [
      'final recheck lists fewer runs than GitHub counts',
      'recheck',
      'The review history could not be confirmed again during the check (Review history could not be confirmed: page 1 lists 5 of the 9 runs GitHub counts for it), so decision run 3 is no longer confirmed as the latest record.',
      'decision run 3',
    ],
    [
      'final recheck finds no decision',
      'empty',
      'The review history could not be confirmed again during the check (it lists no decision where it listed decision run 3), so decision run 3 is no longer confirmed as the latest record.',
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

  it('gives only the neutral unconfirmed step when ten full pages never reach when the PR opened', () => {
    const { observe, api, history, recordRun, base } = fixture();
    for (let page = 1; page <= 10; page += 1)
      api(history + (page === 1 ? '' : '&page=' + page), {
        total_count: 1500,
        workflow_runs: Array.from({ length: 100 }, (_, index) =>
          recordRun(2000 - (page - 1) * 100 - index, base, {
            display_title: 'Review coverage for PR 8',
            created_at: '2026-02-01T00:00:00Z',
          }),
        ),
      });
    const result = observe('handoff');
    expectNotReady(result, unreadableNext('the decision run'));
    expect(result.summary).toContain(
      'The review history for PR 7 could not be read or confirmed (Review history could not be read back to when the PR opened), so it is unknown whether PR 7 has a current decision.',
    );
    expect(result.summary).not.toContain('No recent review decision');
  });

  describe('never selects an older pass or reports a missing decision from history it cannot confirm', () => {
    it.each([
      [
        'a newer row has a blank title',
        (older: Record<string, unknown>, newer: Record<string, unknown>) => ({
          total_count: 2,
          workflow_runs: [{ ...newer, display_title: '  ' }, older],
        }),
        'Review history could not be confirmed: a run on page 1 has no valid id, number or title',
      ],
      [
        'a newer row has no title',
        (older: Record<string, unknown>, newer: Record<string, unknown>) => ({
          total_count: 2,
          workflow_runs: [{ ...newer, display_title: undefined }, older],
        }),
        'Review history could not be confirmed: a run on page 1 has no valid id, number or title',
      ],
      [
        'the page lists fewer runs than GitHub counts',
        (older: Record<string, unknown>) => ({ total_count: 2, workflow_runs: [older] }),
        'Review history could not be confirmed: page 1 lists 1 of the 2 runs GitHub counts for it',
      ],
      [
        'a newer row has no branch',
        (older: Record<string, unknown>, newer: Record<string, unknown>) => ({
          total_count: 2,
          workflow_runs: [{ ...newer, head_branch: null }, older],
        }),
        'Review history could not be confirmed: run 4 is listed without main as its branch',
      ],
      [
        'a newer row says it is unfinished yet succeeded',
        (older: Record<string, unknown>, newer: Record<string, unknown>) => ({
          total_count: 2,
          workflow_runs: [{ ...newer, status: 'in_progress' }, older],
        }),
        'Review history could not be confirmed: run 4 is listed with a state it cannot confirm (in_progress, success)',
      ],
      [
        'a newer row has a state GitHub does not use',
        (older: Record<string, unknown>, newer: Record<string, unknown>) => ({
          total_count: 2,
          workflow_runs: [{ ...newer, status: 'done' }, older],
        }),
        'Review history could not be confirmed: run 4 is listed with a state it cannot confirm (done, success)',
      ],
      [
        'the runs are listed oldest first',
        (older: Record<string, unknown>, newer: Record<string, unknown>) => ({
          total_count: 2,
          workflow_runs: [older, newer],
        }),
        'Review history could not be confirmed: its runs are not in a single newest-first order',
      ],
      [
        'an older row for this PR has a state GitHub does not use',
        (older: Record<string, unknown>, newer: Record<string, unknown>) => ({
          total_count: 2,
          workflow_runs: [newer, { ...older, status: 'paused', conclusion: null }],
        }),
        'Review history could not be confirmed: run 3 is listed with a state it cannot confirm (paused, null)',
      ],
    ])('when %s', (_case, listing, reason) => {
      const { observe, api, history, recordRun, base } = fixture();
      expect(observe('record', fresh).status).toBe(0);
      api(history, listing(recordRun(3, base), recordRun(4, base)));
      const result = observe('handoff');
      expectNotReady(result, unreadableNext('the decision run'));
      for (const text of [result.summary, result.stdout]) {
        expect(text).toContain(
          `The review history for PR 7 could not be read or confirmed (${reason}), so it is unknown whether PR 7 has a current decision.`,
        );
        expect(text).not.toContain('No recent review decision');
        expect(text).not.toContain('decision run 3');
      }
    });
  });

  it('names a history listing that is not valid JSON as the history, not the decision file', () => {
    const { observe, answerText, history } = fixture();
    expect(observe('record', fresh).status).toBe(0);
    answerText(history, '{"total_count": 1, "workflow_runs": [');
    const result = observe('handoff');
    expectNotReady(result, unreadableNext('the decision run'));
    expect(result.summary).toContain(
      'The review history for PR 7 could not be read or confirmed (Review history could not be confirmed: GitHub returned page 1 as text that is not valid JSON), so it is unknown whether PR 7 has a current decision.',
    );
    expect(result.summary).not.toContain('review-decision.json');
  });

  it.each(modes)(
    'refuses a primary pass when the plan requires a second reviewer in %s mode',
    (mode) => {
      const { observe, publish, writeDecision } = fixture({ risk: true, mode });
      writeDecision();
      publish();
      expect(expectNotReady(observe('handoff'))).toContain(
        'The second reviewer is still required.',
      );
    },
  );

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
