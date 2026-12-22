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
type Summary = { evidence: Record<string, string | null> } & Record<string, unknown>;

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
case "$*" in
  'api --method GET repos/${repositoryName}/actions/workflows/review-handoff.yml/runs?'*)
    cat "$(dirname "$0")/runs.json" ;;
  *) exit 1 ;;
esac
`,
    { mode: 0o700 },
  );
  vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
  return ({ base, head }: Pair, change: object = {}) =>
    writeFileSync(
      join(bin, 'runs.json'),
      JSON.stringify({
        total_count: 1,
        workflow_runs: [
          {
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
            ...change,
          },
        ],
      }),
    );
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
        handoff: 21,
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
      'main newly selects a check for the change',
      /has no integration evidence/,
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
      /has no typecheck evidence/,
      ({ evidence }) => rmSync(evidencePath(evidence.typecheck)),
    ],
    [
      'lost its end-state manifest',
      /end-state manifest of the earlier run cannot be read/,
      ({ evidence }) => rmSync(join(evidencePath(evidence.verifier), 'manifest.json')),
    ],
    [
      'has a failed end-state manifest',
      /end states of the earlier run did not pass/,
      ({ evidence }) =>
        writeFileSync(
          join(evidencePath(evidence.verifier), 'manifest.json'),
          '{"result":"failed"}',
        ),
    ],
  ])('runs the full verifier when the earlier run %s', (_name, why, change) => {
    const pull = verifiedPullRequest();
    change(pull);
    expect(pull.verify(pull.refresh(), pull.summary)).toMatchObject(fullRunBecause(why));
    expect(pull.fullVerifier).toHaveBeenCalledOnce();
  });

  it.each<[string, (pull: PullRequest) => void]>([
    ['failed', ({ handoff, base, head }) => handoff({ base, head }, { conclusion: 'failure' })],
    ['covered another head', ({ handoff, base }) => handoff({ base, head: base })],
    ['covered another base', ({ handoff, head }) => handoff({ base: head, head })],
    [
      'was a diagnostic',
      ({ handoff, base, head }) =>
        handoff({ base, head }, { display_title: `Review diagnostic PR 7 ${head} decision 20` }),
    ],
    [
      'ran for another pull request',
      ({ handoff, base, head }) =>
        handoff({ base, head }, { display_title: `Review handoff PR 77 ${head} decision 20` }),
    ],
  ])('runs the full verifier when the handoff check %s', (_name, change) => {
    const pull = verifiedPullRequest();
    change(pull);
    expect(pull.verify(pull.refresh(), pull.summary)).toMatchObject(
      fullRunBecause(/No handoff check passed for PR 7 at/),
    );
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
