import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { matching } from '../../tests/matchers.ts';
import {
  authoredFilesRunner,
  passingRunner,
  passingScan,
  repository,
  stepRunner,
} from '../security/verify-change-fixture.ts';
import type { FixProof, ProveFixInput } from './prove-fix.ts';
import { verifyChange } from './verify-change.ts';

type Pair = { readonly base: string; readonly head: string };

const pullRequest = 7;
const repositoryName = 'StendarCorp/Stendar';
const label = 'notes/label.ts';
const regression = 'notes/label.test.ts';

afterEach(() => vi.unstubAllEnvs());

function handoffCheck(cwd: string) {
  const bin = join(dirname(cwd), 'bin');
  mkdirSync(bin);
  writeFileSync(
    join(bin, 'gh'),
    `#!/bin/sh
cd "$(dirname "$0")" || exit 1
case "$*" in
  'api --method GET repos/${repositoryName}/commits/main')
    printf '{"sha":"%s"}' "$(git -C '${cwd}' rev-parse main)" ;;
  'api --method GET repos/${repositoryName}/actions/runs/21') cat run.json ;;
  'api --method GET repos/${repositoryName}/actions/runs/21/attempts/1/jobs?'*) cat jobs.json ;;
  'api --method GET repos/${repositoryName}/check-runs/22/annotations?'*) cat notices.json ;;
  *) exit 1 ;;
esac
`,
    { mode: 0o700 },
  );
  vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
  const answer = (name: string, value: unknown) =>
    writeFileSync(join(bin, name), JSON.stringify(value));
  return (
    { base, head }: Pair,
    {
      run = {},
      job = {},
      decision = {},
      notices = (notice: object) => [notice],
    }: {
      run?: object;
      job?: object;
      decision?: object;
      notices?: (notice: object) => readonly object[];
    } = {},
  ) => {
    const passed = { status: 'completed', conclusion: 'success' };
    answer('run.json', {
      ...passed,
      id: 21,
      display_title: `Review handoff PR ${pullRequest} ${head} decision 20`,
      path: '.github/workflows/review-handoff.yml',
      event: 'workflow_dispatch',
      run_attempt: 1,
      head_branch: 'main',
      head_sha: base,
      actor: { login: 'operator' },
      repository: { full_name: repositoryName },
      head_repository: { full_name: repositoryName },
      ...run,
    });
    answer('jobs.json', {
      total_count: 1,
      jobs: [
        {
          ...passed,
          id: 22,
          run_id: 21,
          name: 'check / observe',
          steps: [{ ...passed, name: 'Observe the review decision' }],
          ...job,
        },
      ],
    });
    const published = {
      decisionRun: 20,
      decision: {
        pullRequest,
        base,
        head,
        prRun: 19,
        round: 1,
        verified: true,
        verdict: 'primary-ready',
        ...decision,
      },
    };
    answer('notices.json', [
      { title: 'Ready to hand off', message: 'Ready to hand off' },
      ...notices({ title: 'Review decision', message: JSON.stringify(published) }),
    ]);
  };
}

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
        { id: 'notes', roots: ['notes', 'drafts', 'published'] },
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
  write('drafts/first.ts', 'export const draft = 1;\n');
  write('drafts/second.ts', 'export const draft = 2;\n');
  write('orders/submit.ts', "export { shared } from '../notes/shared.ts';\n");
  write('keys/custody.ts', 'export const key = 1;\n');
  write('tests/integration/exchange-lifecycle-fixture.test.ts', 'test fixture\n');
  const base = commit('chore: start');
  git('switch', '--quiet', '--create', 'change');
  const existing = existsSync(join(repo.cwd, path))
    ? readFileSync(join(repo.cwd, path), 'utf8')
    : '';
  write(path, `${existing}export const added = 1;\n`);
  write(regression, 'test fixture\n');
  const head = commit(subject);

  const fullVerifier = vi.fn(passingRunner(repo));
  const proveFix = vi.fn(
    (input: ProveFixInput): FixProof => ({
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
    }),
  );
  const buildRunner = stepRunner({ log: 'build.log' });
  const verify = (pair: Pair) =>
    verifyChange({
      ...repo,
      ...pair,
      authoredFilesRunner: authoredFilesRunner(passingScan),
      runner: fullVerifier,
      integrationRunner: stepRunner({ log: 'integration.log' }),
      buildRunner,
      fixProofRunner: proveFix,
      handoffRun: 21,
    });
  const handoff = handoffCheck(repo.cwd);
  handoff({ base, head });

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
  const refresh = (path?: string, text?: string) => {
    const advanced = landOnMain(path, text);
    return { base: advanced, head: mergeMain() };
  };
  return {
    ...repo,
    commit,
    base,
    head,
    verify,
    fullVerifier,
    proveFix,
    buildRunner,
    handoff,
    landOnMain,
    mergeMain,
    refresh,
  };
}

type PullRequest = ReturnType<typeof verifiedPullRequest>;

const fullRunBecause = (why: RegExp) => ({
  status: 'passed',
  reason: 'full-verifier-passed',
  refresh: { kind: 'refused', problem: matching.stringMatching(why) },
});

describe('refresh of a verified change', { timeout: 60_000 }, () => {
  it.each([
    ['the same module', 'notes/other.ts'],
    ['a money-path module', 'orders/other.ts'],
  ])('skips the full verifier when main only changed other files in %s', (_name, path) => {
    const pull = verifiedPullRequest();
    const pair = pull.refresh(path);

    const result = pull.verify(pair);

    expect(result).toMatchObject({
      ...pair,
      status: 'skipped',
      reason: 'verified-refresh',
      refresh: {
        kind: 'carried',
        handoff: {
          run: 21,
          decisionRun: 20,
          decision: { base: pull.base, head: pull.head, prRun: 19, verdict: 'primary-ready' },
        },
      },
    });
    expect(pull.fullVerifier).not.toHaveBeenCalled();
    expect(pull.typecheckRunner.calls).toHaveLength(0);
  });

  it('skips again from the same decision after a second refresh', () => {
    const pull = verifiedPullRequest();
    pull.refresh();
    const pair = pull.refresh('notes/later.ts');

    expect(pull.verify(pair)).toMatchObject({
      status: 'skipped',
      reason: 'verified-refresh',
    });
    expect(pull.fullVerifier).not.toHaveBeenCalled();
  });

  it.each<[string, RegExp, (pull: PullRequest) => Pair]>([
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
        const { base } = pull.refresh();
        pull.write('notes/extra.ts', 'export const extra = 1;\n');
        return { base, head: pull.commit('feat: extra') };
      },
    ],
    [
      'main has moved past the merge',
      /does not merge the current main/,
      (pull) => {
        const { head } = pull.refresh();
        return { base: pull.landOnMain('notes/later.ts'), head };
      },
    ],
    [
      'main newly selects integration tests for the change',
      /selects integration tests/,
      (pull) =>
        pull.refresh(
          'scripts/ci/integration-selection.json',
          JSON.stringify({
            harnessRoots: ['notes'],
            testPrefixes: ['tests/integration/exchange-lifecycle-'],
            fastLane: { needsBuild: [], excluded: [] },
          }),
        ),
    ],
  ])('runs the full verifier when %s', (_name, why, refresh) => {
    const pull = verifiedPullRequest();
    const pair = refresh(pull);
    expect(pull.verify(pair)).toMatchObject(fullRunBecause(why));
    expect(pull.fullVerifier).toHaveBeenCalledOnce();
  });

  it('runs the full verifier when the change selects integration tests', () => {
    const pull = verifiedPullRequest({ path: 'tooling/verification-venue/src/venue.ts' });
    expect(pull.verify(pull.refresh())).toMatchObject({
      ...fullRunBecause(/selects integration tests/),
      integrationFiles: ['tests/integration/exchange-lifecycle-fixture.test.ts'],
    });
  });

  it('runs the full verifier when main changed a path of the pull request', () => {
    const pull = verifiedPullRequest({ path: 'notes/lines.ts' });
    pull.git('switch', '--quiet', 'main');
    pull.write('notes/lines.ts', 'export const added = 1;\n');
    const base = pull.commit('chore: add the same file');
    pull.git('switch', '--quiet', 'change');
    expect(pull.verify({ base, head: pull.mergeMain() })).toMatchObject(
      fullRunBecause(/Main also changed notes\/lines\.ts/),
    );
    expect(pull.fullVerifier).toHaveBeenCalledOnce();
  });

  it('runs the full verifier when the given base is no longer main', () => {
    const pull = verifiedPullRequest();
    const pair = pull.refresh();
    const main = pull.landOnMain('notes/later.ts');
    expect(pull.verify(pair)).toMatchObject(
      fullRunBecause(new RegExp(`Main is at ${main}, not ${pair.base}`)),
    );
  });

  it('runs the full verifier when the pull request changes the code that decides', () => {
    const pull = verifiedPullRequest({ path: 'scripts/ci/main-refresh.ts' });
    expect(pull.verify(pull.refresh())).toMatchObject(
      fullRunBecause(/main-refresh\.ts is part of the checks that would vouch/),
    );
  });

  it('runs the full verifier when main changed the verifier', () => {
    const pull = verifiedPullRequest();
    expect(pull.verify(pull.refresh('scripts/ci/verify-change.ts'))).toMatchObject(
      fullRunBecause(/Main also changed scripts\/ci\/verify-change\.ts/),
    );
  });

  it('runs the full verifier when a clean merge moves a file of the pull request', () => {
    const pull = verifiedPullRequest({ path: 'drafts/third.ts' });
    pull.git('config', 'merge.directoryRenames', 'true');
    pull.git('switch', '--quiet', 'main');
    pull.git('mv', 'drafts', 'published');
    const base = pull.commit('chore: publish the drafts');
    pull.git('switch', '--quiet', 'change');
    const head = pull.mergeMain();
    expect(pull.git('ls-files', 'published')).toContain('published/third.ts');
    expect(pull.verify({ base, head })).toMatchObject(
      fullRunBecause(/changed the paths, modes or contents/),
    );
    expect(pull.fullVerifier).toHaveBeenCalledOnce();
  });

  it.each([
    ['a money-path file', 'orders/submit.ts', /money path module orders/],
    ['a custody file', 'keys/custody.ts', /custody module keys/],
    ['a file that a money-path module imports', 'notes/shared.ts', /money path module orders/],
  ])('runs the full verifier when the pull request changes %s', (_name, path, why) => {
    const pull = verifiedPullRequest({ path });
    expect(pull.verify(pull.refresh())).toMatchObject(fullRunBecause(why));
    expect(pull.fullVerifier).toHaveBeenCalledOnce();
  });

  type Handoff = NonNullable<Parameters<ReturnType<typeof handoffCheck>>[1]>;
  it.each<[string, RegExp, (pair: Pair) => Handoff]>([
    ['failed', /did not pass/, () => ({ run: { conclusion: 'failure' } })],
    ['is unfinished', /did not pass/, () => ({ run: { status: 'queued', conclusion: null } })],
    ['was rerun', /does not match/, () => ({ run: { run_attempt: 2 } })],
    ['ran on another base', /does not match/, ({ head }) => ({ run: { head_sha: head } })],
    ['ran outside main', /does not match/, () => ({ run: { head_branch: 'change' } })],
    [
      'was a diagnostic',
      /does not match/,
      ({ head }) => ({ run: { display_title: `Review diagnostic PR 7 ${head} decision 20` } }),
    ],
    ['has another job', /lacks a successful observer/, () => ({ job: { name: 'other' } })],
    ['skipped its observer', /lacks a successful observer/, () => ({ job: { steps: [] } })],
    ['published no decision', /Expected one published decision/, () => ({ notices: () => [] })],
    [
      'published two decisions',
      /Expected one published decision/,
      () => ({ notices: (notice) => [notice, notice] }),
    ],
    [
      'published an invalid decision',
      /Invalid review decision/,
      () => ({ decision: { verified: 'yes' } }),
    ],
    [
      'published a decision for another head',
      /does not match/,
      ({ base }) => ({ decision: { head: base } }),
    ],
    [
      'published a decision for another pull request',
      /does not match/,
      () => ({ decision: { pullRequest: 77 } }),
    ],
    [
      'published a decision without a full verifier run',
      /does not record a review and a full verifier run/,
      () => ({ decision: { verified: undefined } }),
    ],
    [
      'published a pass carried from another comparison',
      /does not record a review and a full verifier run/,
      () => ({ decision: { reviewedRun: 12 } }),
    ],
  ])('runs the full verifier when the handoff check %s', (_name, why, change) => {
    const pull = verifiedPullRequest();
    pull.handoff(pull, change(pull));
    expect(pull.verify(pull.refresh())).toMatchObject(fullRunBecause(why));
    expect(pull.fullVerifier).toHaveBeenCalledOnce();
  });

  it('proves the fix again on the refreshed pair and skips the rest', () => {
    const pull = verifiedPullRequest({ subject: 'fix: name the label' });
    const pair = pull.refresh();

    expect(pull.verify(pair)).toMatchObject({
      status: 'skipped',
      reason: 'verified-refresh',
      reviewFixProof: { ...pair, fixCommits: [pull.head], verdict: 'proven' },
    });
    expect(pull.buildRunner.calls).toHaveLength(1);
    expect(pull.fullVerifier).not.toHaveBeenCalled();
  });

  it('fails when the fix is no longer proven on the refreshed pair', () => {
    const pull = verifiedPullRequest({ subject: 'fix: name the label' });
    pull.proveFix.mockImplementation((input) => ({
      verdict: 'not-reproduced',
      detail: 'main fixed it too',
      base: input.base,
      head: input.head,
      fixCommits: input.scope.fixCommits,
      exemptions: [],
      logs: [],
      tests: [],
    }));

    expect(pull.verify(pull.refresh())).toMatchObject({
      status: 'failed',
      reason: 'fix-proof-failed',
      reviewFixProof: null,
    });
  });
});
