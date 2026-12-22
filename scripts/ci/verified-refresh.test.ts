import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { matching } from '../../tests/matchers.ts';
import {
  authoredFilesRunner,
  evidencePath,
  passingRunner,
  passingScan,
  repository,
} from '../security/verify-change-fixture.ts';
import type { FixProof } from './prove-fix.ts';
import { verifyChange } from './verify-change.ts';

const pullRequest = 7;
const repositoryName = 'StendarCorp/Stendar';

function workflowRun(id: number, workflow: string, title: string, change: object = {}) {
  return {
    id,
    run_number: id,
    display_title: title,
    path: `.github/workflows/${workflow}`,
    event: 'workflow_dispatch',
    run_attempt: 1,
    status: 'completed',
    conclusion: 'success',
    head_branch: 'main',
    head_sha: 'a'.repeat(40),
    actor: { login: 'operator' },
    repository: { full_name: repositoryName },
    head_repository: { full_name: repositoryName },
    ...change,
  };
}

function reviewHistory(root: string) {
  const bin = join(root, 'bin');
  mkdirSync(bin);
  writeFileSync(
    join(bin, 'gh'),
    `#!/bin/sh
case "$*" in
  'api --method GET repos/${repositoryName}/actions/workflows/review-'*'.yml/runs?'*) ;;
  *) exit 1 ;;
esac
workflow="\${4#*/workflows/}"
cat "$(dirname "$0")/\${workflow%%/*}.json"
`,
    { mode: 0o700 },
  );
  vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
  const list = (workflow: string, runs: readonly unknown[]) =>
    writeFileSync(
      join(bin, `${workflow}.json`),
      JSON.stringify({ total_count: runs.length, workflow_runs: runs }),
    );
  return {
    decisions: (...ids: number[]) =>
      list(
        'review-coverage.yml',
        ids.map((id) =>
          workflowRun(id, 'review-coverage.yml', `Review coverage for PR ${pullRequest}`),
        ),
      ),
    handoff: (head: string, change: object = {}) =>
      list('review-handoff.yml', [
        workflowRun(
          21,
          'review-handoff.yml',
          `Review handoff PR ${pullRequest} ${head} decision 20`,
          change,
        ),
      ]),
  };
}
afterEach(() => vi.unstubAllEnvs());

const label = 'notes/label.ts';
const regression = 'notes/label.test.ts';

function verifiedPullRequest({ subject = 'feat: name the label', path = label } = {}) {
  const repo = repository();
  const { git, write } = repo;
  git('config', 'user.name', 'fixture');
  git('config', 'user.email', 'fixture@localhost');
  git('config', 'core.hooksPath', '/dev/null');
  const commit = (message: string) => {
    git('add', '-A');
    git('commit', '--quiet', '--message', message);
    return git('rev-parse', 'HEAD');
  };
  write('package.json', '{"name":"fixture","private":true,"type":"module"}\n');
  write('pnpm-workspace.yaml', 'packages: []\n');
  write(
    'scripts/ci/modules.json',
    JSON.stringify({
      modules: [
        { id: 'notes', roots: ['notes'] },
        { id: 'orders', roots: ['orders'], moneyPath: true },
        { id: 'keys', roots: ['keys'], custody: true },
        {
          id: 'root',
          roots: ['package.json', 'pnpm-workspace.yaml', 'runtime.ts', 'scripts', 'tests'],
        },
      ],
    }),
  );
  write(label, "export const first = 'one';\n\n\n\n\n\n\n\nexport const last = 'nine';\n");
  write('notes/shared.ts', 'export const shared = 1;\n');
  write('orders/submit.ts', "export { shared } from '../notes/shared.ts';\n");
  write('tests/integration/exchange-lifecycle-fixture.test.ts', 'test fixture\n');
  write('keys/custody.ts', 'export const key = 1;\n');
  const base = commit('chore: start');
  git('switch', '--quiet', '--create', 'change');
  write(path, `${readFileSync(join(repo.cwd, path), 'utf8')}export const added = 1;\n`);
  write(regression, 'test fixture\n');
  const head = commit(subject);

  const fullVerifier = vi.fn(passingRunner(repo));
  const verify = (
    pair: { readonly base: string; readonly head: string },
    refresh?: { readonly summary: string },
    proof: Partial<FixProof> = {},
  ) =>
    verifyChange({
      ...repo,
      ...pair,
      authoredFilesRunner: authoredFilesRunner(passingScan),
      runner: fullVerifier,
      integrationRunner: () => ({ status: 0 }),
      fixProofRunner: (input) => ({
        verdict: 'proven',
        detail: 'fixture',
        base: input.base,
        head: input.head,
        fixCommits: input.scope.fixCommits,
        exemptions: [],
        logs: [],
        tests: [
          {
            file: regression,
            test: 'names the label',
            head: 'passed',
            base: ['assertion-failed', 'assertion-failed'],
            message: null,
          },
        ],
        ...proof,
      }),
      refresh: refresh && { summary: refresh.summary, pullRequest },
    });
  const first = verify({ base, head });
  expect(first).toMatchObject({ status: 'passed', reason: 'full-verifier-passed' });
  fullVerifier.mockClear();
  const reviews = reviewHistory(dirname(repo.cwd));
  reviews.decisions(20);
  reviews.handoff(head);

  const landOnMain = (path = 'notes/other.ts', text = 'export const other = 1;\n') => {
    git('switch', '--quiet', 'main');
    write(path, text);
    const advanced = commit('chore: advance main');
    git('switch', '--quiet', 'change');
    return advanced;
  };
  const mergeMain = () => {
    git('merge', '--quiet', '--no-ff', '--message', 'Merge main', 'main');
    return git('rev-parse', 'HEAD');
  };
  return {
    ...repo,
    commit,
    base,
    head,
    summary: evidencePath(first.evidence.summary),
    verify,
    fullVerifier,
    reviews,
    landOnMain,
    mergeMain,
  };
}

type PullRequest = ReturnType<typeof verifiedPullRequest>;

const fullRunBecause = (why: RegExp) => ({
  status: 'passed',
  reason: 'full-verifier-passed',
  refresh: { kind: 'refused', problem: matching.stringMatching(why) },
});

describe('refresh of a verified change', { timeout: 60_000 }, () => {
  it('skips the full verifier when main merges in cleanly and leaves the change alone', () => {
    const pull = verifiedPullRequest();
    const base = pull.landOnMain();
    const head = pull.mergeMain();

    const result = pull.verify({ base, head }, pull);

    expect(result).toMatchObject({
      base,
      head,
      status: 'skipped',
      reason: 'verified-refresh',
      refresh: {
        kind: 'carried',
        verified: { base: pull.base, head: pull.head },
        ready: { head: pull.head, decision: 20, handoff: 21 },
      },
    });
    expect(pull.fullVerifier).not.toHaveBeenCalled();
    expect(pull.typecheckRunner.calls).toHaveLength(1);
    expect(JSON.parse(readFileSync(evidencePath(result.evidence.summary), 'utf8'))).toEqual(result);
  });

  it('skips again from the same full run after a second refresh reviewed at the first', () => {
    const pull = verifiedPullRequest();
    pull.landOnMain();
    pull.reviews.handoff(pull.mergeMain());
    const base = pull.landOnMain('notes/later.ts');

    expect(pull.verify({ base, head: pull.mergeMain() }, pull)).toMatchObject({
      status: 'skipped',
      reason: 'verified-refresh',
    });
    expect(pull.fullVerifier).not.toHaveBeenCalled();
  });

  it.each<[string, RegExp, (pull: PullRequest) => { base: string; head: string }]>([
    [
      'the merge carries an extra edit',
      /differs from a clean automatic merge/,
      (pull) => {
        const base = pull.landOnMain();
        pull.git('merge', '--quiet', '--no-ff', '--no-commit', 'main');
        pull.write('notes/shared.ts', 'export const shared = 2;\n');
        return { base, head: pull.commit('Merge main') };
      },
    ],
    [
      'the merge resolves a conflict',
      /differs from a clean automatic merge/,
      (pull) => {
        const base = pull.landOnMain(label, 'export const replaced = 1;\n');
        expect(() => pull.mergeMain()).toThrow();
        pull.write(label, 'export const resolved = 1;\n');
        return { base, head: pull.commit('Merge main') };
      },
    ],
    [
      'another commit follows the merge',
      /is not a merge of main/,
      (pull) => {
        const base = pull.landOnMain();
        pull.mergeMain();
        pull.write('notes/extra.ts', 'export const extra = 1;\n');
        return { base, head: pull.commit('feat: extra') };
      },
    ],
    [
      'main has moved past the merge',
      /does not merge the current main/,
      (pull) => {
        pull.landOnMain();
        const head = pull.mergeMain();
        return { base: pull.landOnMain('notes/later.ts'), head };
      },
    ],
    [
      'main changed a path of the pull request',
      /Main also changed notes\/label\.ts/,
      (pull) => {
        const text = pull.git('show', `main:${label}`).replace('one', 'two');
        return { base: pull.landOnMain(label, `${text}\n`), head: pull.mergeMain() };
      },
    ],
  ])('runs the full verifier when %s', (_name, why, refresh) => {
    const pull = verifiedPullRequest();
    const pair = refresh(pull);
    expect(pull.verify(pair, pull)).toMatchObject(fullRunBecause(why));
    expect(pull.fullVerifier).toHaveBeenCalledOnce();
  });

  it('runs the full verifier when the merge changes the diff without a new overlap', () => {
    const pull = verifiedPullRequest();
    const text = pull.git('show', `main:${label}`).replace('one', 'two');
    const verifiedBase = pull.landOnMain(label, `${text}\n`);
    const verified = pull.verify({ base: verifiedBase, head: pull.head });
    pull.fullVerifier.mockClear();
    const base = pull.landOnMain();

    expect(
      pull.verify(
        { base, head: pull.mergeMain() },
        { summary: evidencePath(verified.evidence.summary) },
      ),
    ).toMatchObject(fullRunBecause(/changed the paths, modes or contents/));
    expect(pull.fullVerifier).toHaveBeenCalledOnce();
  });

  it.each([
    ['a money-path file', 'orders/submit.ts', /money path module orders/],
    ['a custody file', 'keys/custody.ts', /custody module keys/],
    ['a file that a money-path module imports', 'notes/shared.ts', /money path module orders/],
  ])('runs the full verifier when the pull request changes %s', (_name, path, why) => {
    const pull = verifiedPullRequest({ path });
    const base = pull.landOnMain();
    expect(pull.verify({ base, head: pull.mergeMain() }, pull)).toMatchObject(fullRunBecause(why));
    expect(pull.fullVerifier).toHaveBeenCalledOnce();
  });

  it.each<[string, (summary: Record<string, unknown>) => unknown]>([
    ['failed', (summary) => ({ ...summary, status: 'failed', reason: 'verifier-failed' })],
    [
      'was itself skipped',
      (summary) => ({ ...summary, status: 'skipped', reason: 'verified-refresh' }),
    ],
    ['is not a summary', () => ({})],
  ])('runs the full verifier when the earlier run %s', (_name, change) => {
    const pull = verifiedPullRequest();
    const base = pull.landOnMain();
    const summary = join(pull.evidenceParent, 'earlier.json');
    writeFileSync(
      summary,
      JSON.stringify(
        change(JSON.parse(readFileSync(pull.summary, 'utf8')) as Record<string, unknown>),
      ),
    );
    expect(pull.verify({ base, head: pull.mergeMain() }, { summary })).toMatchObject(
      fullRunBecause(/does not record a passing full verifier run/),
    );
    expect(pull.fullVerifier).toHaveBeenCalledOnce();
  });

  it.each<[string, RegExp, (pull: PullRequest) => void]>([
    [
      'no review decision is recorded',
      /No recent review decision/,
      ({ reviews }) => reviews.decisions(),
    ],
    [
      'a later decision has no handoff',
      /No handoff check passed for PR 7 under its latest decision 22/,
      ({ reviews }) => reviews.decisions(22, 20),
    ],
    [
      'the handoff check failed',
      /No handoff check passed for PR 7/,
      ({ reviews, head }) => reviews.handoff(head, { conclusion: 'failure' }),
    ],
    [
      'the reviewed head is not part of the refresh',
      /The latest review of PR 7 does not cover this change/,
      ({ reviews, base }) => reviews.handoff(base),
    ],
  ])('runs the full verifier when %s', (_name, why, review) => {
    const pull = verifiedPullRequest();
    review(pull);
    const base = pull.landOnMain();
    expect(pull.verify({ base, head: pull.mergeMain() }, pull)).toMatchObject(fullRunBecause(why));
    expect(pull.fullVerifier).toHaveBeenCalledOnce();
  });

  it('keeps the fix proof of the verified pair', () => {
    const pull = verifiedPullRequest({ subject: 'fix: name the label' });
    const base = pull.landOnMain();

    expect(pull.verify({ base, head: pull.mergeMain() }, pull)).toMatchObject({
      status: 'skipped',
      reason: 'verified-refresh',
      reviewFixProof: {
        base: pull.base,
        head: pull.head,
        fixCommits: [pull.head],
        verdict: 'proven',
        assertion: { file: regression, test: 'names the label' },
      },
    });
  });

  it.each<[string, (proof: Record<string, unknown>) => unknown, RegExp]>([
    ['is missing', () => null, /Invalid PR fix proof/],
    [
      'names another fix commit',
      (proof) => ({ ...proof, fixCommits: ['0'.repeat(40)] }),
      /covers different commits/,
    ],
  ])('runs the full verifier when the earlier fix proof %s', (_name, change, why) => {
    const pull = verifiedPullRequest({ subject: 'fix: name the label' });
    const base = pull.landOnMain();
    const earlier = JSON.parse(readFileSync(pull.summary, 'utf8')) as {
      reviewFixProof: Record<string, unknown>;
    };
    const summary = join(pull.evidenceParent, 'earlier.json');
    writeFileSync(
      summary,
      JSON.stringify({ ...earlier, reviewFixProof: change(earlier.reviewFixProof) }),
    );
    const result = pull.verify({ base, head: pull.mergeMain() }, { summary });
    expect(result).toMatchObject(fullRunBecause(why));
    expect(pull.fullVerifier).toHaveBeenCalledOnce();
    expect(result.reviewFixProof).toMatchObject({ base, verdict: 'proven' });
  });
});
