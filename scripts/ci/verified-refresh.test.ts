import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { matching } from '../../tests/matchers.ts';
import {
  authoredFilesRunner,
  evidencePath,
  passingRunner,
  passingScan,
  repository,
  stepRunner,
} from '../security/verify-change-fixture.ts';
import type { FixProof, ProveFixInput } from './prove-fix.ts';
import { verifyChange } from './verify-change.ts';

type Pair = { readonly base: string; readonly head: string };
type Summary = {
  evidence: Record<string, string | null>;
  digests: Record<string, string>;
} & Record<string, unknown>;

const pullRequest = 7;
const repositoryName = 'StendarCorp/Stendar';
const label = 'notes/label.ts';
const regression = 'notes/label.test.ts';

afterEach(() => vi.unstubAllEnvs());

function handoffHistory(root: string) {
  const bin = join(root, 'bin');
  mkdirSync(bin);
  writeFileSync(
    join(bin, 'gh'),
    `#!/bin/sh
cd "$(dirname "$0")" || exit 1
case "$*" in
  'api --method GET repos/${repositoryName}/actions/workflows/review-handoff.yml/runs?'*) cat runs.json ;;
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
      earlier = [],
      job = {},
      decision = {},
      decisionRun = 20,
      notices = (notice: object) => [notice],
    }: {
      run?: object;
      earlier?: readonly object[];
      job?: object;
      decision?: object;
      decisionRun?: number;
      notices?: (notice: object) => readonly object[];
    } = {},
  ) => {
    const passed = {
      id: 21,
      display_title: `Review handoff PR ${pullRequest} ${head} decision 20`,
      path: '.github/workflows/review-handoff.yml',
      event: 'workflow_dispatch',
      run_attempt: 1,
      status: 'completed',
      conclusion: 'success',
      head_branch: 'main',
      head_sha: base,
      actor: { login: 'operator' },
      repository: { full_name: repositoryName },
      head_repository: { full_name: repositoryName },
    };
    const runs = [
      { ...passed, ...run },
      ...earlier.map((row, index) => ({ ...passed, id: 11 + index, ...row })),
    ];
    answer('runs.json', { total_count: runs.length, workflow_runs: runs });
    answer('jobs.json', {
      total_count: 1,
      jobs: [{ id: 22, run_id: 21, conclusion: 'success', ...job }],
    });
    answer('notices.json', [
      { title: 'Ready to hand off', annotation_level: 'notice', message: 'Ready to hand off' },
      ...notices({
        title: 'Review decision',
        annotation_level: 'notice',
        message: JSON.stringify({
          decisionRun,
          decision: {
            pullRequest,
            base,
            head,
            prRun: 19,
            round: 1,
            verdict: 'primary-ready',
            ...decision,
          },
        }),
      }),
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
  const verify = (pair: Pair, summary?: string) =>
    verifyChange({
      ...repo,
      ...pair,
      authoredFilesRunner: authoredFilesRunner(passingScan),
      runner: fullVerifier,
      integrationRunner: stepRunner({ log: 'integration.log' }),
      buildRunner,
      fixProofRunner: proveFix,
      refresh: summary === undefined ? undefined : { summary, pullRequest },
    });
  const first = verify({ base, head });
  expect(first).toMatchObject({ status: 'passed', reason: 'full-verifier-passed' });
  fullVerifier.mockClear();
  proveFix.mockClear();
  const handoff = handoffHistory(dirname(repo.cwd));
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
  const summary = evidencePath(first.evidence.summary);
  const editSummary = (edit: (summary: Summary) => object) => {
    const earlier = JSON.parse(readFileSync(summary, 'utf8')) as Summary;
    writeFileSync(summary, JSON.stringify({ ...earlier, ...edit(earlier) }));
  };
  return {
    ...repo,
    commit,
    base,
    head,
    summary,
    evidence: first.evidence,
    editSummary,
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

    const result = pull.verify(pair, pull.summary);

    expect(result).toMatchObject({
      ...pair,
      status: 'skipped',
      reason: 'verified-refresh',
      refresh: {
        kind: 'carried',
        verified: { base: pull.base, head: pull.head },
        handoff: {
          run: 21,
          decisionRun: 20,
          decision: { base: pull.base, head: pull.head, prRun: 19, verdict: 'primary-ready' },
        },
        evidence: pull.evidence,
      },
    });
    expect(pull.fullVerifier).not.toHaveBeenCalled();
    expect(pull.typecheckRunner.calls).toHaveLength(1);
    expect(JSON.parse(readFileSync(evidencePath(result.evidence.summary), 'utf8'))).toEqual(result);
  });

  it('skips again from the same full run after a second refresh', () => {
    const pull = verifiedPullRequest();
    pull.refresh();
    const pair = pull.refresh('notes/later.ts');

    expect(pull.verify(pair, pull.summary)).toMatchObject({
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
    expect(pull.verify(pair, pull.summary)).toMatchObject(fullRunBecause(why));
    expect(pull.fullVerifier).toHaveBeenCalledOnce();
  });

  it('runs the full verifier when the change selects integration tests that the earlier run passed', () => {
    const pull = verifiedPullRequest({ path: 'tooling/verification-venue/src/venue.ts' });
    expect(pull.evidence.integration).not.toBeNull();
    expect(pull.verify(pull.refresh(), pull.summary)).toMatchObject({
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
    expect(pull.verify({ base, head: pull.mergeMain() }, pull.summary)).toMatchObject(
      fullRunBecause(/Main also changed notes\/lines\.ts/),
    );
    expect(pull.fullVerifier).toHaveBeenCalledOnce();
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
    expect(pull.verify({ base, head }, pull.summary)).toMatchObject(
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
    expect(pull.verify(pull.refresh(), pull.summary)).toMatchObject(fullRunBecause(why));
    expect(pull.fullVerifier).toHaveBeenCalledOnce();
  });

  it.each<[string, RegExp, (pull: PullRequest) => void]>([
    [
      'failed',
      /does not record a passing full verifier run/,
      ({ editSummary }) => editSummary(() => ({ status: 'failed', reason: 'verifier-failed' })),
    ],
    [
      'was itself skipped',
      /does not record a passing full verifier run/,
      ({ editSummary }) => editSummary(() => ({ status: 'skipped', reason: 'verified-refresh' })),
    ],
    [
      'compared other commits',
      /did not verify one head that contains its base/,
      ({ editSummary, head }) => editSummary(() => ({ comparison: `${head}..${head}` })),
    ],
    [
      'verified another tree',
      /verified another tree than its head/,
      ({ editSummary, base }) => editSummary(() => ({ merged: base })),
    ],
    [
      'lacks a check that the verifier runs now',
      /has no lint evidence/,
      ({ editSummary }) =>
        editSummary(({ evidence: { lint: _lint, ...evidence } }) => ({ evidence })),
    ],
    [
      'lost the evidence of a check',
      /evidence of the earlier run cannot be read/,
      ({ evidence }) => rmSync(evidencePath(evidence.typecheck)),
    ],
    [
      'has a log that was written after it',
      /typecheck evidence is not what the earlier run recorded/,
      ({ evidence }) => writeFileSync(evidencePath(evidence.typecheck), 'a later run\n'),
    ],
    [
      'names the evidence of another run',
      /verifier evidence is not what the earlier run recorded/,
      ({ editSummary, evidenceParent }) => {
        const verifier = join(evidenceParent, 'verifier-later');
        mkdirSync(verifier);
        writeFileSync(join(verifier, 'manifest.json'), '{"result":"passed","runId":"later"}');
        editSummary(({ evidence }) => ({ evidence: { ...evidence, verifier } }));
      },
    ],
    [
      'gained an end-state file',
      /verifier evidence is not what the earlier run recorded/,
      ({ evidence }) => writeFileSync(join(evidencePath(evidence.verifier), '99-later.json'), '{}'),
    ],
    [
      'lost its end-state manifest',
      /verifier evidence is not what the earlier run recorded/,
      ({ evidence }) => rmSync(join(evidencePath(evidence.verifier), 'manifest.json')),
    ],
    [
      'recorded no digest for a check',
      /format evidence is not what the earlier run recorded/,
      ({ editSummary }) =>
        editSummary(({ digests: { format: _format, ...digests } }) => ({ digests })),
    ],
    [
      'recorded no digests',
      /does not record a passing full verifier run/,
      ({ editSummary }) => editSummary(() => ({ digests: null })),
    ],
  ])('runs the full verifier when the earlier run %s', (_name, why, change) => {
    const pull = verifiedPullRequest();
    change(pull);
    expect(pull.verify(pull.refresh(), pull.summary)).toMatchObject(fullRunBecause(why));
    expect(pull.fullVerifier).toHaveBeenCalledOnce();
  });

  it.each<[string, RegExp, (pull: PullRequest) => void]>([
    [
      'failed',
      /successful first attempt/,
      ({ handoff, base, head }) => handoff({ base, head }, { run: { conclusion: 'failure' } }),
    ],
    [
      'failed after it had passed',
      /successful first attempt/,
      ({ handoff, base, head }) =>
        handoff({ base, head }, { run: { conclusion: 'failure' }, earlier: [{}] }),
    ],
    [
      'was rerun',
      /successful first attempt/,
      ({ handoff, base, head }) => handoff({ base, head }, { run: { run_attempt: 2 } }),
    ],
    [
      'covered another head',
      /No handoff check ran for PR 7 at/,
      ({ handoff, base }) => handoff({ base, head: base }),
    ],
    [
      'covered another base',
      /No handoff check ran for PR 7 at/,
      ({ handoff, head }) => handoff({ base: head, head }),
    ],
    [
      'was a diagnostic',
      /No handoff check ran for PR 7 at/,
      ({ handoff, base, head }) =>
        handoff(
          { base, head },
          { run: { display_title: `Review diagnostic PR 7 ${head} decision 20` } },
        ),
    ],
    [
      'ran for another pull request',
      /No handoff check ran for PR 7 at/,
      ({ handoff, base, head }) =>
        handoff(
          { base, head },
          { run: { display_title: `Review handoff PR 77 ${head} decision 20` } },
        ),
    ],
    [
      'has no successful job',
      /Expected one successful job/,
      ({ handoff, base, head }) => handoff({ base, head }, { job: { conclusion: 'skipped' } }),
    ],
    [
      'passed without publishing a decision, as for an emergency exception',
      /Expected one published decision/,
      ({ handoff, base, head }) => handoff({ base, head }, { notices: () => [] }),
    ],
    [
      'published two decisions',
      /Expected one published decision/,
      ({ handoff, base, head }) =>
        handoff({ base, head }, { notices: (notice) => [notice, notice] }),
    ],
    [
      'published an unreadable decision',
      /published an invalid decision/,
      ({ handoff, base, head }) =>
        handoff({ base, head }, { notices: (notice) => [{ ...notice, message: '{"decision' }] }),
    ],
    [
      'published a decision for another base',
      /published a decision for another comparison/,
      ({ handoff, base, head }) => handoff({ base, head }, { decision: { base: head } }),
    ],
    [
      'published a decision for another head',
      /published a decision for another comparison/,
      ({ handoff, base, head }) => handoff({ base, head }, { decision: { head: base } }),
    ],
    [
      'published a decision for another pull request',
      /published a decision for another comparison/,
      ({ handoff, base, head }) => handoff({ base, head }, { decision: { pullRequest: 77 } }),
    ],
    [
      'published another decision than it was asked about',
      /published a decision for another comparison/,
      ({ handoff, base, head }) => handoff({ base, head }, { decisionRun: 18 }),
    ],
    [
      'published a hold',
      /does not report PR 7 at .* ready/,
      ({ handoff, base, head }) => handoff({ base, head }, { decision: { verdict: 'hold' } }),
    ],
    [
      'published an emergency',
      /does not report PR 7 at .* ready/,
      ({ handoff, base, head }) => handoff({ base, head }, { decision: { verdict: 'emergency' } }),
    ],
    [
      'published a pass carried from another comparison',
      /carries a review of another comparison/,
      ({ handoff, base, head }) => handoff({ base, head }, { decision: { reviewedRun: 12 } }),
    ],
  ])('runs the full verifier when the handoff check %s', (_name, why, change) => {
    const pull = verifiedPullRequest();
    change(pull);
    expect(pull.verify(pull.refresh(), pull.summary)).toMatchObject(fullRunBecause(why));
    expect(pull.fullVerifier).toHaveBeenCalledOnce();
  });

  it('proves the fix again on the refreshed pair and skips the rest', () => {
    const pull = verifiedPullRequest({ subject: 'fix: name the label' });
    const pair = pull.refresh();

    expect(pull.verify(pair, pull.summary)).toMatchObject({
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

    expect(pull.verify(pull.refresh(), pull.summary)).toMatchObject({
      status: 'failed',
      reason: 'fix-proof-failed',
      reviewFixProof: null,
    });
  });
});
