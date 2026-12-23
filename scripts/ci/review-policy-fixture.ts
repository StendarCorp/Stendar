import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterAll, onTestFinished } from 'vitest';
import { isolatedChildEnvironment } from '../../tests/isolated-home.ts';
import { systemNow } from '../../tests/test-clock.ts';
import { emergencyPolicyFiles } from './emergency-review.ts';
import { githubReadTimeoutMs } from './review-artifacts.ts';
import { reviewGitText } from './review-git.ts';
import { enforcementFile } from './review-enforcement.ts';
import { planChange } from './review-plan.ts';

export const heldReadMarginSeconds = githubReadTimeoutMs / 1000 - 10;

export type Outcome = {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly summary: string;
  readonly output: string;
};

const pilotHistory =
  'actions/workflows/review-coverage.yml/runs?event=workflow_dispatch&branch=main&per_page=100';
export const judgeWorkflow = '.github/workflows/review-policy.yml';
const emergencyHistory =
  'actions/workflows/emergency-review.yml/runs?event=workflow_dispatch&per_page=100';

const beforeQueueing = '2026-01-02T00:00:00Z';
const whenQueued = '2026-01-03T00:00:00Z';
export const afterQueueing = '2026-01-04T00:00:00Z';

type PlannedHistory = {
  readonly directory: string;
  readonly original: string;
  readonly reviewed: string;
  readonly base: string;
  readonly head: string;
};

const shared = mkdtempSync(join(tmpdir(), 'review-policy-shared-'));
afterAll(() => rmSync(shared, { recursive: true, force: true }));
const plannedHistories = new Map<string, PlannedHistory>();

export function reviewPolicyFixture({ fix = false, dual = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'review-policy-'));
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

  function enforce(mode: 'advisory' | 'enforced' | (string & {})) {
    write(join(repo, enforcementFile), JSON.stringify({ version: 1, mode }) + '\n');
  }
  function createHistory() {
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
          { id: 'control', roots: ['control'], moneyPath: true },
          { id: 'root', roots: ['package.json', 'pnpm-workspace.yaml', 'scripts', '.github'] },
        ],
      }),
    );
    for (const path of [...emergencyPolicyFiles, judgeWorkflow])
      write(join(repo, path), `protected ${path}\n`);
    enforce('advisory');
    git('init', '-q');
    const original = commit('scripts/ci/review-plan.ts', 'planner');
    const change = dual
      ? 'control/src/actions/pay.ts'
      : fix
        ? 'docs/src/demo.ts'
        : 'docs/src/content/docs/reference/demo.md';
    const reviewed = commit(change, 'change', fix ? 'fix(docs): correct the example' : 'change');
    git('switch', '--detach', original);
    const base = commit('notes/formatting.md', 'target');
    git('switch', '--detach', reviewed);
    git('merge', '--no-ff', '-m', 'refresh', base);
    const head = git('rev-parse', 'HEAD');
    git('switch', '--detach', base);
    return { original, reviewed, base, head };
  }
  const variant = JSON.stringify({ fix, dual });
  const planned = plannedHistories.get(variant);
  if (planned) cpSync(planned.directory, root, { recursive: true });
  const { original, reviewed, base, head } = planned ?? createHistory();

  const api = (path: string, data: unknown) =>
    write(join(root, path + '.response'), JSON.stringify(data));
  writeFileSync(
    join(root, 'gh'),
    `#!/bin/sh
[ "$1 $2 $3" = 'api --method GET' ] || exit 1
cd .. || exit 1
path="\${4#repos/org/app/}"
if [ -f "$path.waits" ]; then
  read -r until rest < "$path.waits"
  printf '%s\\n' "$rest" > "$path.waits"
  if [ -n "$until" ] && [ "$until" != 0 ]; then date +%s >> "$path.started"; fi
  while [ -n "$until" ] && [ "$until" != 0 ] && [ "$(date +%s)" -lt "$until" ]; do sleep 0.2; done
fi
cat "$path.response" || exit 1
if [ -f "$path.next.response" ]; then
  mv "$path.next.response" "$path.response"
  if [ -f "$path.later.response" ]; then mv "$path.later.response" "$path.next.response"; fi
  if [ -f "$path.last.response" ]; then mv "$path.last.response" "$path.later.response"; fi
fi
`,
    { mode: 0o700 },
  );
  function later(path: string, ...responses: readonly unknown[]) {
    const [next, after, last] = responses;
    write(join(root, path + '.next.response'), JSON.stringify(next));
    if (responses.length > 1) write(join(root, path + '.later.response'), JSON.stringify(after));
    if (responses.length > 2) write(join(root, path + '.last.response'), JSON.stringify(last));
  }
  function waitBefore(path: string, ...untilSeconds: readonly number[]) {
    const latest = Math.floor(Date.now() / 1000) + githubReadTimeoutMs / 1000 - 5;
    const tooLong = untilSeconds.find((until) => until > latest);
    if (tooLong !== undefined)
      throw new Error(
        `A read held until ${tooLong} would outlast the ${githubReadTimeoutMs} ms GitHub read timeout`,
      );
    const leadSeconds = Math.round((Date.now() - systemNow()) / 1000);
    const systemUntil = untilSeconds.map((until) => (until === 0 ? 0 : until - leadSeconds));
    write(join(root, path + '.waits'), systemUntil.join(' ') + '\n');
    write(join(root, path + '.started'), '');
    return Object.assign(() => readFileSync(join(root, path + '.waits'), 'utf8').trim() === '', {
      startedAt: () =>
        readFileSync(join(root, path + '.started'), 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((started) => Number(started) + leadSeconds),
    });
  }
  function upload(id: number, name: string) {
    const archive = execFileSync('zip', ['-q', '-', name + '.json'], { cwd: root });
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
  function ciRun(id: number, sha: string, run_attempt = 1) {
    api(`actions/runs/${id}`, {
      ...run,
      id,
      head_sha: sha,
      run_attempt,
      event: 'pull_request',
      path: '.github/workflows/ci.yml',
    });
  }
  function plan(id: number, planBase: string, planHead: string, altered = {}) {
    write(
      join(root, 'stendar-review-plan.json'),
      JSON.stringify({ ...planChange({ repo, base: planBase, head: planHead }), ...altered }),
    );
    upload(id, 'stendar-review-plan');
  }
  function ci(id: number, ciBase: string, ciHead: string, conclusion = 'success') {
    ciRun(id, ciHead);
    api(`actions/runs/${id}/jobs?per_page=100`, {
      total_count: 1,
      jobs: [planningJob({ job: { run_id: id, status: 'completed', conclusion } })],
    });
    plan(id, ciBase, ciHead);
  }
  if (!planned) {
    ci(1, original, reviewed);
    ci(2, base, head);
    const directory = join(shared, String(plannedHistories.size));
    cpSync(root, directory, { recursive: true });
    plannedHistories.set(variant, { directory, original, reviewed, base, head });
  }
  api('commits/main', { sha: base });
  api('collaborators/operator/permission', { permission: 'write' });
  function pullRequestAt(sha: string, extra: Record<string, unknown> = {}, number = 7) {
    api(`pulls/${number}`, {
      node_id: 'PR_7',
      state: 'open',
      merged: false,
      draft: false,
      labels: [],
      user: actor,
      head: { sha, repo: { id: 1, full_name: 'org/app' } },
      base: { ref: 'main', repo: { id: 1 } },
      created_at: '2026-01-01T00:00:00Z',
      number,
      merged_at: null,
      ...extra,
    });
  }
  pullRequestAt(head);
  api('rules/branches/main?per_page=100&page=1', [
    { type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'ci' }] } },
  ]);
  function requiredCheck(state: string, sha = head) {
    api(`commits/${sha}/status?per_page=100&page=1`, {
      total_count: 1,
      statuses: [{ id: 1, context: 'ci', state }],
    });
    api(`commits/${sha}/check-runs?check_name=ci&filter=latest&per_page=100&page=1`, {
      total_count: 0,
      check_runs: [],
    });
  }
  requiredCheck('success');
  api(pilotHistory, { total_count: 0, workflow_runs: [] });
  api(emergencyHistory, { total_count: 0, workflow_runs: [] });

  type Verdict = 'primary-ready' | 'both-ready' | 'hold' | 'emergency';
  const decisions = new Map<number, Record<string, unknown>>();
  function decidePullRequest(
    pullRequest: number,
    id: number,
    decision: { head: string; prRun: number; verdict: Verdict; groupTree?: string | undefined },
    recordedAt = beforeQueueing,
  ) {
    write(
      join(root, 'review-decision.json'),
      JSON.stringify({
        pullRequest,
        base,
        round: decision.verdict === 'emergency' ? 0 : 1,
        ...decision,
      }),
    );
    decisions.set(pullRequest, {
      ...run,
      id,
      run_number: id,
      display_title: `Review coverage for PR ${pullRequest}`,
      event: 'workflow_dispatch',
      path: '.github/workflows/review-coverage.yml',
      head_branch: 'main',
      head_sha: base,
      created_at: recordedAt,
    });
    api(pilotHistory, {
      total_count: decisions.size,
      workflow_runs: [...decisions.values()].toSorted(
        (one, other) => Number(other.run_number) - Number(one.run_number),
      ),
    });
    upload(id, 'review-decision');
  }
  function decide(verdict: Verdict, decided = head, id = 3, groupTree?: string) {
    decidePullRequest(7, id, { head: decided, prRun: 2, verdict, groupTree });
  }
  function pullRequest(number: number, files: Readonly<Record<string, string>>) {
    git('switch', '--detach', base);
    for (const [path, text] of Object.entries(files)) commit(path, text, `change ${path}`);
    const proposed = git('rev-parse', 'HEAD');
    git('switch', '--detach', base);
    pullRequestAt(proposed, {}, number);
    requiredCheck('success', proposed);
    ci(number * 10, base, proposed);
    return {
      number,
      head: proposed,
      decide: (
        verdict: Verdict,
        groupTree?: string,
        { id = number * 10 + 1, recordedAt }: { id?: number; recordedAt?: string } = {},
      ) =>
        decidePullRequest(
          number,
          id,
          { head: proposed, prRun: number * 10, verdict, groupTree },
          recordedAt,
        ),
    };
  }

  const summary = join(root, 'summary');
  const output = join(root, 'output');
  function spawn(
    script: string,
    env: Record<string, string>,
    args: readonly string[] = [],
  ): Outcome {
    write(summary, '');
    write(output, '');
    const result = spawnSync(process.execPath, [resolve(script), ...args], {
      cwd: repo,
      encoding: 'utf8',
      timeout: 60_000,
      env: {
        ...isolatedChildEnvironment(),
        PATH: `${root}:${process.env.PATH}`,
        NODE_COMPILE_CACHE: join(shared, 'cache'),
        GITHUB_STEP_SUMMARY: summary,
        GITHUB_OUTPUT: output,
        GITHUB_REPOSITORY: 'org/app',
        GITHUB_ACTOR: 'operator',
        GITHUB_RUN_ATTEMPT: '1',
        GITHUB_REF: 'refs/heads/main',
        GITHUB_SHA: base,
        GITHUB_WORKFLOW_REF: 'org/app/.github/workflows/merge-queue.yml@refs/heads/main',
        GITHUB_WORKFLOW_SHA: env.GITHUB_SHA ?? base,
        RUNNER_TEMP: root,
        ...env,
      },
    });
    return {
      status: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
      summary: readFileSync(summary, 'utf8'),
      output: readFileSync(output, 'utf8'),
    };
  }

  const issuedNow = () => new Date(Date.now() - 60_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
  function record(overrides: Record<string, string> = {}, createdAt = issuedNow(), id = 40) {
    api(`actions/runs/${id}`, {
      ...run,
      id,
      run_number: id,
      event: 'workflow_dispatch',
      path: '.github/workflows/emergency-review.yml',
      head_branch: 'main',
      head_sha: base,
      created_at: createdAt,
    });
    return spawn('scripts/ci/emergency-review.ts', {
      GITHUB_RUN_ID: String(id),
      EMERGENCY_PR: '7',
      EMERGENCY_BASE: base,
      EMERGENCY_HEAD: head,
      EMERGENCY_PR_RUN: '2',
      EMERGENCY_DECLARED_ACTOR: 'implementer',
      EMERGENCY_REASON: 'main-ci-blocked',
      EMERGENCY_REVIEW_OUTAGE: 'false',
      EMERGENCY_INCIDENT_RECORDED: 'true',
      ...overrides,
    });
  }
  function authorization(): Record<string, unknown> {
    const parsed: unknown = JSON.parse(
      readFileSync(join(root, 'emergency-review-authorization.json'), 'utf8'),
    );
    if (typeof parsed !== 'object' || parsed === null) throw new Error('No authorization');
    return { ...parsed };
  }
  function forge(changes: Record<string, unknown>) {
    write(
      join(root, 'emergency-review-authorization.json'),
      JSON.stringify({ ...authorization(), ...changes }),
    );
  }
  function publishEmergency(runChanges: Record<string, unknown> = {}, id = 40) {
    const recorded = authorization();
    api(emergencyHistory, {
      total_count: 1,
      workflow_runs: [
        {
          ...run,
          id,
          run_number: id,
          display_title: 'Emergency review for PR 7',
          event: 'workflow_dispatch',
          path: '.github/workflows/emergency-review.yml',
          head_branch: 'main',
          head_sha: base,
          created_at: recorded.issuedAt,
          ...runChanges,
        },
      ],
    });
    upload(id, 'emergency-review-authorization');
  }
  function emergency(overrides: Record<string, string> = {}, createdAt?: string) {
    const recorded = record(overrides, createdAt);
    if (recorded.status !== 0) throw new Error(recorded.stderr + recorded.summary);
    publishEmergency();
  }

  function judgedAhead(
    number: number,
    sha: string,
    ...changes: readonly Record<string, unknown>[]
  ) {
    api(`actions/workflows/review-policy.yml/runs?event=merge_group&head_sha=${sha}&per_page=100`, {
      total_count: changes.length,
      workflow_runs: changes.map((change, index) => ({
        ...run,
        id: 200 + index,
        head_sha: sha,
        head_branch: `gh-readonly-queue/main/pr-${number}-${git('rev-parse', `${sha}^`)}`,
        event: 'merge_group',
        path: judgeWorkflow,
        created_at: whenQueued,
        ...change,
      })),
    });
  }
  function enqueue(number: number, proposed: string, next: string, main: string, ciRunId: number) {
    const merged = git('merge-tree', '--write-tree', next, proposed);
    const candidate = git('commit-tree', merged, '-p', next, '-m', 'queue');
    api('commits/main', { sha: main });
    api('commits/' + candidate, {
      sha: candidate,
      parents: [{ sha: next }],
      committer: { login: 'web-flow' },
      commit: { verification: { verified: true }, tree: { sha: merged } },
    });
    api(`actions/workflows/ci.yml/runs?event=merge_group&head_sha=${candidate}&per_page=100`, {
      total_count: 1,
      workflow_runs: [
        {
          ...run,
          id: ciRunId,
          head_sha: candidate,
          event: 'merge_group',
          path: '.github/workflows/ci.yml',
          status: 'in_progress',
          conclusion: null,
        },
      ],
    });
    api(`actions/runs/${ciRunId}/jobs?per_page=100`, {
      total_count: 1,
      jobs: [planningJob({ job: { run_id: ciRunId } })],
    });
    plan(ciRunId, main, candidate);
    return {
      next,
      candidate,
      tree: git('rev-parse', `${next}^{tree}`),
      env: {
        GITHUB_EVENT_NAME: 'merge_group',
        GROUP_REF: `gh-readonly-queue/main/pr-${number}-${next}`,
        GROUP_BASE: next,
        GROUP_HEAD: candidate,
        GITHUB_SHA: candidate,
        GITHUB_WORKFLOW_REF: `org/app/${judgeWorkflow}@refs/heads/gh-readonly-queue/main/pr-${number}-${next}`,
        GITHUB_WORKFLOW_SHA: candidate,
        REVIEW_POLICY_SHA: main,
      },
    };
  }
  function queue({ advance = false, path = 'notes/other.md', text = 'other', ahead = false } = {}) {
    git('switch', '--detach', base);
    const next = advance || ahead ? commit(path, text) : base;
    git('switch', '--detach', base);
    if (ahead) {
      pullRequestAt(next, {}, 8);
      requiredCheck('success', next);
      decidePullRequest(8, 1, { head: next, prRun: 80, verdict: 'primary-ready' });
      judgedAhead(8, next, {});
    }
    return enqueue(7, head, next, ahead ? base : next, 5);
  }

  function admission(env: Record<string, string> = {}) {
    return spawn('scripts/ci/review-policy.ts', {
      GITHUB_EVENT_NAME: 'workflow_dispatch',
      REVIEW_POLICY_SHA: base,
      REVIEW_PR: '7',
      REVIEW_HEAD: head,
      ...env,
    });
  }
  function handoff(env: Record<string, string> = {}) {
    return spawn('scripts/ci/review-coverage.ts', {
      GITHUB_EVENT_NAME: 'workflow_dispatch',
      GITHUB_RUN_ID: '60',
      REVIEW_PHASE: 'handoff',
      REVIEW_PR: '7',
      REVIEW_HEAD: head,
      ...env,
    });
  }
  function gate(judgment: string, env: Record<string, string> = {}) {
    return spawn('scripts/ci/queue-gate.ts', {
      GITHUB_EVENT_NAME: 'workflow_dispatch',
      GITHUB_RUN_ID: '61',
      QUEUE_PULL_REQUEST: '7',
      QUEUE_HEAD: head,
      QUEUE_JUDGMENT: judgment,
      ...env,
    });
  }
  function candidate(group: { env: Record<string, string> }, env: Record<string, string> = {}) {
    return spawn('scripts/ci/review-policy.ts', { ...group.env, ...env });
  }

  return {
    root,
    repo,
    git,
    commit,
    write,
    api,
    later,
    waitBefore,
    pilotHistory,
    emergencyHistory,
    original,
    reviewed,
    base,
    head,
    ci,
    ciRun,
    plan,
    pullRequestAt,
    requiredCheck,
    decide,
    spawn,
    record,
    authorization,
    forge,
    publishEmergency,
    emergency,
    pullRequest,
    enqueue,
    judgedAhead,
    queue,
    admission,
    handoff,
    gate,
    enforce,
    candidate,
  };
}

export const planningJob = ({
  job = {},
  save = {},
}: {
  readonly job?: Record<string, unknown>;
  readonly save?: Record<string, unknown>;
} = {}) => ({
  id: 1,
  run_id: 5,
  name: 'Plan change verification and review',
  status: 'in_progress',
  conclusion: null,
  steps: [
    { name: 'Save the plan', status: 'completed', conclusion: 'success', ...save },
    { name: 'Verify the models in the protected plan', status: 'in_progress', conclusion: null },
  ],
  ...job,
});

export function passed(outcome: Outcome) {
  if (outcome.status !== 0)
    throw new Error(`Expected a pass:\n${outcome.summary}\n${outcome.stderr}`);
  return outcome.summary;
}

export function refused(outcome: Outcome) {
  if (outcome.status !== 1 || !outcome.summary.includes('not confirmed'))
    throw new Error(`Expected a refusal:\n${outcome.summary}\n${outcome.stderr}`);
  return outcome.summary + outcome.stderr;
}
