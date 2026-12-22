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
  function upload(run: number, name: string, value: unknown) {
    put(name + '.json', value);
    const archive = execFileSync('zip', ['-q', '-', name + '.json'], { cwd: root });
    writeFileSync(join(root, 'zip' + run), archive);
    const digest = 'sha256:' + createHash('sha256').update(archive).digest('hex');
    put('artifacts' + run, {
      total_count: 1,
      artifacts: [{ id: run, name, expired: false, workflow_run: { id: run }, digest }],
    });
  }
  const publish = (value: unknown) => upload(20, 'review-decision', value);
  publish(decision);
  upload(prRun, 'stendar-review-plan', {});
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
  put('user', { login: 'operator' });
  put('main-tip', { sha: base });
  put('events', []);
  const pr = {
    number: 7,
    created_at: '2026-01-01T00:00:00Z',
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
if test -z "\${HTTPS_PROXY:-}"; then echo 'gh: Bad credentials (HTTP 401)' >&2; exit 1; fi
if test -e refused-path; then
  case "$4" in
    $(cat refused-path)) cat refused-output >&2; exit 1 ;;
  esac
fi
case "$4" in
  user) cat user ;;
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
  */runs/20/artifacts*) cat artifacts20 ;;
  */runs/14/artifacts*) cat artifacts14 ;;
  */artifacts/*/zip) cat "zip$(basename "$(dirname "$4")")" ;;
  */review-coverage.yml/runs*) cat history ;;
  */runs/21/attempts/1/jobs*) cat jobs21 ;;
  */runs/22/attempts/1/jobs*)
    for file in main-tip events history pr 21; do
      if test -e "next-$file"; then cp "next-$file" "$file"; fi
    done
    cat jobs22 ;;
  */actions/runs/*)
    file=$(basename "$4")
    if test -e "first-$file"; then mv "first-$file" seen; cat seen; else cat "$file"; fi ;;
  */commits/main) cat main-tip ;;
  */issues/7/events*) cat events ;;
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
        HTTPS_PROXY: 'http://proxy.test',
      },
    });
  function refuse(path: string, output: string) {
    writeFileSync(join(root, 'refused-path'), path);
    writeFileSync(join(root, 'refused-output'), output);
  }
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
  return { decision, receipt, run, put, publish, requests, record, check, job, pr, refuse };
}

function success(result: ReturnType<ReturnType<typeof fixture>['run']>): unknown {
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout);
}

const dispatch = (workflow: string, inputs: unknown) => ({
  workflow,
  body: { ref: 'main', return_run_details: true, inputs },
});
const queueEvent = (id: number, event: string) => ({ id, event: event + '_merge_queue' });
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
    const { run, put, receipt, pr, requests } = fixture();
    if (change === 'main') put('next-main-tip', { sha: 'b'.repeat(40) });
    if (change === 'head') put('next-pr', { ...pr, head: { ...pr.head, sha: 'b'.repeat(40) } });
    if (change === 'hold') put('next-pr', { ...pr, labels: [{ name: 'outside-hold' }] });
    if (change === 'queued') put('next-events', [queueEvent(1, 'added_to')]);
    expect(run('queue', JSON.stringify(receipt)).status).toBe(1);
    expect(requests()).toEqual([handoff('prequeue')]);
  });

  it('carries original CI and refresh evidence on separate decisions without increasing the round', () => {
    const { decision, publish, requests, run, receipt } = fixture();
    const refreshOf = 'c'.repeat(40);
    const goAhead = 'Maintainer approved this extra round';
    const extra = { ...decision, round: 4, goAhead };
    for (const input of [
      { ...extra, reviewedRun: 9 },
      { ...extra, refreshOf },
    ]) {
      publish(input);
      expect(success(run('record', JSON.stringify(input)))).toEqual(receipt);
    }
    const common = {
      ...target,
      base: decision.base,
      'pr-run': '14',
      round: '4',
      verdict: 'both-ready',
      'go-ahead': goAhead,
    };
    expect(requests()).toEqual([
      dispatch('review-coverage.yml', { ...common, 'reviewed-run': '9' }),
      handoff('handoff'),
      dispatch('review-coverage.yml', { ...common, 'refresh-of': refreshOf }),
      handoff('handoff'),
    ]);
  });

  it('never retries a queue write whose response was lost, even if another owner finds the PR already queued', () => {
    const { run, put, receipt, requests } = fixture();
    put('lost-merge-queue.yml', true);
    const queue = () => run('queue', JSON.stringify(receipt));
    const uncertain = queue();
    expect(uncertain.status).toBe(1);
    expect(uncertain.stdout).toBe('');
    expect(uncertain.stderr).toContain('Unknown merge-queue.yml dispatch outcome. Reconcile');
    put('events', [queueEvent(1, 'added_to')]);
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

  it.each([
    ['no title', { display_title: null }],
    ['the title of its workflow', { display_title: 'Observe review coverage' }],
    ['no account', { actor: null }],
    ['no commit', { head_sha: null }],
    ['no status', { status: null }],
  ])('waits for a run that GitHub first returns with %s', (_, missing) => {
    const { decision, receipt, run, put, record, requests } = fixture();
    put('first-20', { ...record, status: 'queued', conclusion: null, ...missing });
    const result = run('record', JSON.stringify(decision));
    expect(success(result)).toEqual(receipt);
    expect(result.stderr).toBe(
      `review-coverage.yml https://github.com/${repository}/actions/runs/20\n` +
        `review-handoff.yml https://github.com/${repository}/actions/runs/21\n`,
    );
    expect(requests().map((r) => r.workflow)).toEqual([
      'review-coverage.yml',
      'review-handoff.yml',
    ]);
  });

  it('refuses a dispatched run whose finished details name another PR', () => {
    const { decision, run, put, record, requests } = fixture();
    const other = { ...record, display_title: 'Review coverage for PR 8' };
    put('first-20', { ...other, status: 'in_progress', conclusion: null });
    put('20', other);
    const result = run('record', JSON.stringify(decision));
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('Run 20 does not match the expected first dispatch on main');
    expect(requests().map((r) => r.workflow)).toEqual(['review-coverage.yml']);
  });

  it('gives a receipt for a handoff check that already passed without another dispatch', () => {
    const { run, receipt, put, check, requests } = fixture();
    const resume = (...runs: string[]) => run('resume', '7', head, '20', ...runs);
    expect(success(resume('21'))).toEqual(receipt);
    expect(resume('22').stderr).toContain('Run 22 does not match');
    put('21', { ...check(21, 'handoff'), conclusion: 'failure' });
    expect(resume('21').stderr).toContain('Run 21 did not pass');
    expect(resume('21', '22').stderr).toContain('Usage: ');
    expect(resume('0').stderr).toContain('Usage: ');
    expect(requests()).toEqual([]);
  });

  it.each([
    ['user', 'gh: Bad credentials (HTTP 401)', 'GitHub rejected the credentials (HTTP 401)'],
    ['*/pulls/7', 'gh: Not available (HTTP 403)', 'refused this account or session (HTTP 403)'],
    ['*/commits/main', 'gh: Server Error (HTTP 502)', 'GitHub answered (HTTP 502)'],
    [
      '*/actions/artifacts/14/zip',
      'Get "https://storage.test/plan.zip?sig=signature": Forbidden',
      'could not connect to storage.test',
    ],
    ['*/issues/7/events*', 'unexpected end of input', 'gh gave no HTTP status or host'],
  ])('names the refused read and its cause before recording anything (%s)', (path, output, why) => {
    const { decision, run, refuse, requests } = fixture();
    refuse(path, output);
    const result = run('record', JSON.stringify(decision));
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain(
      `GET ${path.replace('*', `repos/${repository}`).split('*')[0]}`,
    );
    expect(result.stderr).toContain(why);
    expect(result.stderr).not.toContain('signature');
    expect(requests()).toEqual([]);
  });

  it('names the refused read of a published decision before checking or queueing it', () => {
    const { run, receipt, refuse, requests } = fixture();
    refuse('*/artifacts/20/zip', 'Get "https://storage.test/decision.zip": Forbidden');
    for (const args of [
      ['resume', '7', head, '20'],
      ['queue', JSON.stringify(receipt)],
    ])
      expect(run(...args).stderr).toContain('could not connect to storage.test');
    expect(requests()).toEqual([]);
  });

  it.each([
    ['left the queue', [queueEvent(1, 'added_to'), queueEvent(2, 'removed_from')], false],
    ['was queued again', [queueEvent(3, 'added_to'), queueEvent(2, 'removed_from')], true],
    ['has unreadable events', { message: 'none' }, true],
    ['has an event without an ID', [{ event: 'labeled' }], true],
    [
      'has more events than are read',
      Array.from({ length: 100 }, (_, id) => ({ id: id + 1, event: 'labeled' })),
      true,
    ],
  ])('decides whether a PR that %s may be queued', (_, events, queued) => {
    const { run, receipt, put, requests } = fixture();
    put('events', events);
    const result = run('resume', '7', head, '20');
    if (queued) expect(result.stderr).toContain('PR 7 may already be queued');
    else expect(success(result)).toEqual(receipt);
    expect(requests()).toEqual(queued ? [] : [handoff('handoff')]);
  });
});
