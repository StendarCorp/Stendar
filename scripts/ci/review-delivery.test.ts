import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { isolatedChildEnvironment } from '../../tests/isolated-home.ts';
import { reviewGitText } from './review-git.ts';

const repository = 'StendarCorp/Stendar';
const head = 'a'.repeat(40);
const pullRequest = 7;
const prRun = 14;

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'review-delivery-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'main');
  mkdirSync(cwd);
  const git = (...args: string[]) => reviewGitText(cwd, ...args).trim();
  git('init', '-q', '-b', 'main');
  git(
    '-c',
    'user.email=test@localhost',
    '-c',
    'user.name=test',
    'commit',
    '--allow-empty',
    '-qm',
    'main',
  );
  const base = git('rev-parse', 'HEAD');
  const decision = { pullRequest, base, head, prRun, verdict: 'both-ready', round: 2 };
  const receipt = { repository, pullRequest, base, head, prRun, decisionRun: 20, handoffRun: 21 };
  const put = (name: string, value: unknown) =>
    writeFileSync(join(root, name), JSON.stringify(value));
  function publish(value: unknown) {
    put('review-decision.json', value);
    const archive = execFileSync('zip', ['-q', '-', 'review-decision.json'], { cwd: root });
    writeFileSync(join(root, 'zip'), archive);
    const digest = 'sha256:' + createHash('sha256').update(archive).digest('hex');
    put('artifacts', {
      total_count: 1,
      artifacts: [
        { id: 44, name: 'review-decision', expired: false, workflow_run: { id: 20 }, digest },
      ],
    });
  }
  publish(decision);
  const main = {
    head_branch: 'main',
    head_sha: base,
    run_attempt: 1,
    actor: { login: 'operator' },
    repository: { full_name: repository },
    head_repository: { full_name: repository },
    event: 'workflow_dispatch',
    status: 'completed',
    conclusion: 'success',
  };
  const record = {
    ...main,
    id: 20,
    run_number: 8,
    path: '.github/workflows/review-coverage.yml',
    display_title: 'Review coverage for PR 7',
  };
  put('20', record);
  put('history', { total_count: 1, workflow_runs: [record] });
  const check = (id: number, purpose: string) => ({
    ...main,
    id,
    path: '.github/workflows/review-handoff.yml',
    display_title: `Review ${purpose} PR 7 ${head} decision 20`,
  });
  put('21', check(21, 'handoff'));
  put('22', check(22, 'prequeue'));
  const job = (id: number) => ({
    run_id: id,
    name: 'check / observe',
    status: 'completed',
    conclusion: 'success',
    steps: [{ name: 'Observe the review decision', status: 'completed', conclusion: 'success' }],
  });
  for (const id of [21, 22]) put('jobs' + id, { total_count: 1, jobs: [job(id)] });
  const pull = {
    number: 7,
    headRefOid: head,
    baseRefName: 'main',
    createdAt: '2026-01-01T00:00:00Z',
    mergeQueueEntry: null,
    state: 'OPEN',
  };
  const live = (changes = {}, oid = base) => ({
    data: {
      viewer: { login: 'operator' },
      repository: { ref: { target: { oid } }, pullRequest: { ...pull, ...changes } },
    },
  });
  put('live', live());
  const pr = {
    node_id: 'PR_test',
    state: 'open',
    merged: false,
    draft: false,
    head: { sha: head, repo: { id: 1 } },
    base: { ref: 'main', repo: { id: 1 } },
    user: { login: 'author' },
    labels: [],
  };
  put('pr', pr);
  put('review-coverage.yml', { workflow_run_id: 20 });
  put('handoff', { workflow_run_id: 21 });
  put('prequeue', { workflow_run_id: 22 });
  put('merge-queue.yml', { workflow_run_id: 23 });
  writeFileSync(
    join(root, 'gh'),
    `#!/bin/sh
set -eu
cd "$(dirname "$0")"
case "$4" in
  graphql)
    grep -q '"variables":{"owner":"StendarCorp","name":"Stendar","number":7}' || exit 1
    cat live ;;
  repos/StendarCorp/Stendar/actions/workflows/*/dispatches)
    test "$3" = POST && test "$5" = --input && test "$6" = - || exit 1
    workflow=$(basename "$(dirname "$4")")
    body=$(cat)
    printf '%s %s\\n' "$workflow" "$body" >> requests
    case "$body" in
      *prequeue*) file=prequeue ;;
      *handoff*) file=handoff ;;
      *) file=$workflow ;;
    esac
    if test -e "lost-$file"; then exit 1; fi
    cat "$file" ;;
  */runs/20/artifacts*) cat artifacts ;;
  */artifacts/44/zip) cat zip ;;
  */review-coverage.yml/runs*) cat history ;;
  */runs/21/attempts/1/jobs*) cat jobs21 ;;
  */runs/22/attempts/1/jobs*)
    for file in live history pr 21; do
      if test -e "next-$file"; then cp "next-$file" "$file"; fi
    done
    cat jobs22 ;;
  */actions/runs/*) cat "$(basename "$4")" ;;
  */pulls/7) cat pr ;;
  */collaborators/*/permission) echo '{"permission":"write"}' ;;
  */rules/branches/main*) echo '[{"type":"required_status_checks","parameters":{"required_status_checks":[{"context":"CI"}]}}]' ;;
  */commits/*/status*) echo '{"total_count":0,"statuses":[]}' ;;
  */commits/*/check-runs*) echo '{"total_count":1,"check_runs":[{"name":"CI","conclusion":"success"}]}' ;;
  *) exit 1 ;;
esac
`,
    { mode: 0o755 },
  );
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [resolve('scripts/ci/review-delivery.ts'), ...args], {
      cwd,
      encoding: 'utf8',
      env: {
        ...isolatedChildEnvironment(),
        PATH: root + ':' + process.env.PATH,
        GH_TOKEN: 'fixture',
      },
    });
  function requests() {
    const path = join(root, 'requests');
    if (!existsSync(path)) return [];
    return readFileSync(path, 'utf8')
      .trim()
      .split('\n')
      .map((line) => {
        const split = line.indexOf(' ');
        const body: unknown = JSON.parse(line.slice(split + 1));
        return { workflow: line.slice(0, split), body };
      });
  }
  return { decision, receipt, run, put, publish, requests, record, check, job, live, pr };
}

function success(result: ReturnType<ReturnType<typeof fixture>['run']>): unknown {
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout);
}

const dispatch = (workflow: string, inputs: unknown) => ({
  workflow,
  body: { ref: 'main', return_run_details: true, inputs },
});
const target = { 'pull-request': '7', head };
const handoff = (purpose: string) =>
  dispatch('review-handoff.yml', { ...target, decision: '20', purpose });

describe('review delivery through GitHub', () => {
  it('publishes a portable handoff and only queues after a separate request with a fresh check', () => {
    const { decision, receipt, run, requests } = fixture();
    const first = success(run('record', JSON.stringify(decision)));
    expect(first).toEqual(receipt);
    const recorded = dispatch('review-coverage.yml', {
      ...target,
      base: decision.base,
      'pr-run': '14',
      round: '2',
      verdict: 'both-ready',
    });
    expect(requests()).toEqual([recorded, handoff('handoff')]);
    expect(success(run('queue', JSON.stringify(first)))).toEqual({
      ...receipt,
      prequeueRun: 22,
      queueRun: 23,
    });
    expect(requests()).toEqual([
      recorded,
      handoff('handoff'),
      handoff('prequeue'),
      dispatch('merge-queue.yml', target),
    ]);
  });

  it('can resume without republishing and prepare a manual entry without queueing', () => {
    const { run, receipt, requests } = fixture();
    expect(success(run('resume', '7', head, '20'))).toEqual(receipt);
    expect(success(run('check-only', JSON.stringify(receipt)))).toEqual({
      ...receipt,
      prequeueRun: 22,
    });
    expect(requests()).toEqual([handoff('handoff'), handoff('prequeue')]);
  });

  it.each(['hold', 'emergency'])(
    'stops after recording %s and cannot resume into a pass',
    (verdict) => {
      const { run, publish, decision, requests } = fixture();
      const stopped = { ...decision, verdict };
      publish(stopped);
      expect(success(run('record', JSON.stringify(stopped)))).toEqual({ decisionRun: 20, verdict });
      expect(run('resume', '7', head, '20').status).toBe(1);
      expect(requests().map((r) => r.workflow)).toEqual(['review-coverage.yml']);
    },
  );

  it('refuses a different published verdict and does not retry an ambiguous write', () => {
    const { run, put, decision, requests } = fixture();
    expect(run('record', JSON.stringify({ ...decision, verdict: 'primary-ready' })).status).toBe(1);
    put('review-coverage.yml', {});
    expect(run('record', JSON.stringify(decision)).stderr).toContain('Reconcile');
    expect(requests().map((r) => r.workflow)).toEqual([
      'review-coverage.yml',
      'review-coverage.yml',
    ]);
  });

  it('refuses a missing record, a different receipt, a diagnostic, a rerun and a skipped observer', () => {
    const { run, put, receipt, check, job, requests } = fixture();
    const queue = () => run('queue', JSON.stringify(receipt));
    expect(run('queue', JSON.stringify({ ...receipt, prRun: 8 })).status).toBe(1);
    put('21', check(21, 'diagnostic'));
    expect(queue().status).toBe(1);
    put('21', { ...check(21, 'handoff'), run_attempt: 2 });
    expect(queue().status).toBe(1);
    put('21', check(21, 'handoff'));
    put('jobs21', { total_count: 1, jobs: [{ ...job(21), conclusion: 'skipped' }] });
    expect(queue().status).toBe(1);
    put('history', { total_count: 0, workflow_runs: [] });
    expect(run('resume', '7', head, '20').status).toBe(1);
    expect(requests()).toEqual([]);
  });

  it('refuses a reused check ID and a superseding decision at the same commits', () => {
    const { run, put, receipt, requests, record } = fixture();
    put('prequeue', { workflow_run_id: 21 });
    expect(run('queue', JSON.stringify(receipt)).status).toBe(1);
    put('prequeue', { workflow_run_id: 22 });
    put('next-history', {
      total_count: 2,
      workflow_runs: [{ ...record, id: 24, run_number: 9 }, record],
    });
    expect(run('queue', JSON.stringify(receipt)).status).toBe(1);
    expect(requests()).toEqual([handoff('prequeue'), handoff('prequeue')]);
  });

  it.each(['main', 'head', 'hold', 'queued'])('rechecks %s after the second check', (change) => {
    const { run, put, receipt, live, pr, requests } = fixture();
    if (change === 'main') put('next-live', live({}, 'b'.repeat(40)));
    if (change === 'head') put('next-live', live({ headRefOid: 'b'.repeat(40) }));
    if (change === 'hold') put('next-pr', { ...pr, labels: [{ name: 'outside-hold' }] });
    if (change === 'queued') put('next-live', live({ mergeQueueEntry: { id: 'existing' } }));
    expect(run('queue', JSON.stringify(receipt)).status).toBe(1);
    expect(requests()).toEqual([handoff('prequeue')]);
  });

  it('carries original CI, refresh and group evidence on separate decisions without increasing the round', () => {
    const { decision, publish, requests, run, receipt } = fixture();
    const refreshOf = 'c'.repeat(40);
    const group = { tree: 'd'.repeat(40), ahead: [4, 5] };
    const ahead = group.ahead.map((number) => ({
      pullRequest: number,
      head: 'e'.repeat(40),
      decisionRun: number,
    }));
    const goAhead = 'Maintainer approved this extra round';
    const extra = { ...decision, verdict: 'primary-ready', round: 4, goAhead };
    for (const input of [
      { ...extra, reviewedRun: 9 },
      { ...extra, refreshOf, group },
    ]) {
      publish('group' in input ? { ...input, group: { ...group, ahead } } : input);
      expect(success(run('record', JSON.stringify(input)))).toEqual(receipt);
    }
    const common = {
      ...target,
      base: decision.base,
      'pr-run': '14',
      round: '4',
      verdict: 'primary-ready',
      'go-ahead': goAhead,
    };
    expect(requests()).toEqual([
      dispatch('review-coverage.yml', { ...common, 'reviewed-run': '9' }),
      handoff('handoff'),
      dispatch('review-coverage.yml', {
        ...common,
        'refresh-of': refreshOf,
        group: JSON.stringify(group),
      }),
      handoff('handoff'),
    ]);
  });

  it('refuses a published group other than the one submitted', () => {
    const { decision, publish, run } = fixture();
    const input = { ...decision, verdict: 'primary-ready' };
    const group = { tree: 'd'.repeat(40), ahead: [4] };
    const member = { pullRequest: 5, head: 'e'.repeat(40), decisionRun: 51 };
    for (const published of [input, { ...input, group: { ...group, ahead: [member] } }]) {
      publish(published);
      expect(run('record', JSON.stringify({ ...input, group })).stderr).toContain(
        'differs from the submitted decision',
      );
    }
  });

  it('never retries a queue write whose response was lost, even if another owner finds the PR already queued', () => {
    const { run, put, receipt, requests, live } = fixture();
    put('lost-merge-queue.yml', true);
    const queue = () => run('queue', JSON.stringify(receipt));
    const uncertain = queue();
    expect(uncertain.status).toBe(1);
    expect(uncertain.stdout).toBe('');
    expect(uncertain.stderr).toContain('Unknown merge-queue.yml dispatch outcome. Reconcile');
    put('live', live({ mergeQueueEntry: { id: 'existing' } }));
    expect(queue().stderr).toContain('already be queued');
    expect(requests()).toEqual([handoff('prequeue'), dispatch('merge-queue.yml', target)]);
  });

  it('checks the observer step and rejects a rerun of the first check while the second runs', () => {
    const { run, put, receipt, requests, job, check } = fixture();
    const queue = () => run('queue', JSON.stringify(receipt));
    put('jobs22', { total_count: 1, jobs: [{ ...job(22), steps: [] }] });
    expect(queue().stderr).toContain('lacks a successful observer');
    put('jobs22', { total_count: 1, jobs: [job(22)] });
    put('next-21', { ...check(21, 'handoff'), run_attempt: 2 });
    expect(queue().stderr).toContain('Run 21 does not match');
    expect(requests()).toEqual([handoff('prequeue'), handoff('prequeue')]);
  });

  it('rejects the previous comparison, an unrelated run and private inputs before dispatch', () => {
    const { run, put, receipt, requests, check, decision, publish } = fixture();
    const queue = () => run('queue', JSON.stringify(receipt));
    expect(run('record', JSON.stringify({ ...decision, report: 'private' })).status).toBe(1);
    put('21', { ...check(21, 'handoff'), head_sha: 'c'.repeat(40) });
    expect(queue().stderr).toContain('Run 21 does not match');
    put('21', { ...check(21, 'handoff'), repository: { full_name: 'other/app' } });
    expect(queue().stderr).toContain('Run 21 does not match');
    publish({ ...decision, head: 'b'.repeat(40) });
    expect(queue().stderr).toContain('covers another PR head');
    expect(requests()).toEqual([]);
  });
});
