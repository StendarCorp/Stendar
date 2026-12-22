import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { dump, load } from 'js-yaml';
import { assert, describe, expect, it, vi } from 'vitest';

import { isolatedChildEnvironment } from '../../tests/isolated-home.ts';
import { matching } from '../../tests/matchers.ts';
import {
  authoredFilesRunner,
  passingRunner,
  passingScan,
  repository,
  repositoryImportClosure,
  stepRunner,
  workspaceRoot,
} from '../security/verify-change-fixture.ts';
import { repeatedOnGitHub, repeatProblem } from './clean-refresh.ts';
import type { FixProof, ProveFixInput } from './prove-fix.ts';
import { planChange } from './review-plan.ts';
import { stepsOnlyGitHubRuns, WORKFLOW_PATH } from './run-static-checks.ts';
import { fieldOf } from './unknown-fields.ts';
import { verifyChange, type VerifyChangeOptions } from './verify-change.ts';

type Pair = { readonly base: string; readonly head: string };

const label = 'notes/label.ts';
const regression = 'notes/label.test.ts';
const workflow = readFileSync(join(workspaceRoot, WORKFLOW_PATH), 'utf8');

function reviewedPullRequest({ subject = 'feat: name the label', path = label } = {}) {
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
  write(WORKFLOW_PATH, workflow);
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
          roots: [
            '.github',
            'package.json',
            'pnpm-workspace.yaml',
            'runtime.ts',
            'scripts',
            'tests',
          ],
        },
      ],
    }),
  );
  write(label, "export const first = 'one';\n\n\n\n\n\n\n\nexport const last = 'nine';\n");
  write('notes/shared.ts', 'export const shared = 1;\n');
  write('orders/submit.ts', "export { shared } from '../notes/shared.ts';\n");
  write('keys/custody.ts', 'export const key = 1;\n');
  write('tests/integration/exchange-lifecycle-fixture.test.ts', 'test fixture\n');
  commit('chore: start');
  git('switch', '--quiet', '--create', 'change');
  const existing = existsSync(join(repo.cwd, path))
    ? readFileSync(join(repo.cwd, path), 'utf8')
    : '';
  write(path, `${existing}export const added = 1;\n`);
  write(regression, 'test fixture\n');
  const reviewedHead = commit(subject);

  const proof =
    (verdict: 'proven' | 'not-reproduced') =>
    ({ base, head, scope }: ProveFixInput): FixProof => ({
      verdict,
      detail: 'fixture',
      base,
      head,
      fixCommits: scope.fixCommits,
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
    });
  const fullVerifier = vi.fn(passingRunner(repo));
  const authoredFiles = authoredFilesRunner(passingScan);
  const verify = (pair: Pair, options: VerifyChangeOptions = {}) =>
    verifyChange({
      ...repo,
      authoredFilesRunner: authoredFiles,
      runner: fullVerifier,
      integrationRunner: stepRunner({ log: 'integration.log' }),
      fixProofRunner: proof('proven'),
      reviewedHead,
      ...options,
      ...pair,
    });
  const landOnMain = (landed = 'notes/other.ts', text = 'export const other = 1;\n') => {
    git('switch', '--quiet', 'main');
    write(landed, text);
    const advanced = commit('chore: advance main');
    git('switch', '--quiet', 'change');
    return advanced;
  };
  const mergeMain = () => {
    git('merge', '--quiet', '--no-ff', '--message', 'Merge main', 'main');
    return git('rev-parse', 'HEAD');
  };
  const refresh = (landed?: string, text?: string) => {
    const base = landOnMain(landed, text);
    return { base, head: mergeMain() };
  };
  return {
    ...repo,
    commit,
    reviewedHead,
    proof,
    verify,
    fullVerifier,
    landOnMain,
    mergeMain,
    refresh,
  };
}

type PullRequest = ReturnType<typeof reviewedPullRequest>;

const jobsOf = (source: unknown, id: string) => fieldOf(fieldOf(source, 'jobs'), id);

const repeats = Object.values(repeatedOnGitHub).flatMap((jobs) =>
  jobs === 'local-only' ? [] : jobs,
);

describe('a reviewed change that only merged main', { timeout: 60_000 }, () => {
  it.each([
    ['an unrelated file', 'notes/other.ts'],
    ['money code that the change does not touch', 'orders/other.ts'],
  ])('leaves the repeats to GitHub without calling them passed when main changed %s', (_, path) => {
    const pull = reviewedPullRequest();
    const pair = pull.refresh(path);

    const result = pull.verify(pair);

    expect(result).toMatchObject({
      ...pair,
      merged: pair.head,
      status: 'left-to-github',
      reason: 'clean-refresh',
      refresh: { reviewedHead: pull.reviewedHead, repeatedLocallyBecause: null },
    });
    expect(result.leftToGitHub.map(({ check, jobs }) => [check, jobs])).toEqual([
      ['format', ['pull-request-static']],
      ['lint', ['pull-request-static']],
      ['typecheck', ['pull-request-static']],
      ['logErrorNames', ['pull-request-static']],
      ['staticChecks', ['pull-request-static', 'secret-scan', 'review-plan']],
      ['verifier', ['verify-stendar']],
    ]);
    for (const { check } of result.leftToGitHub)
      expect(result.evidence, check).toHaveProperty(check, null);
    for (const runner of [
      pull.formatRunner,
      pull.lintRunner,
      pull.typecheckRunner,
      pull.logErrorNamesRunner,
      pull.staticChecksRunner,
    ])
      expect(runner.calls).toHaveLength(0);
    expect(pull.fullVerifier).not.toHaveBeenCalled();
    expect(result.evidence.authoredFiles).not.toBeNull();
    expect(pull.typeAwareLintRunner.calls).toHaveLength(1);
    expect(pull.advisedCommandsRunner.calls).toHaveLength(1);
    expect(planChange({ repo: pull.cwd, ...pair }).checks).toEqual(
      matching.arrayContaining([
        'full-source-verification',
        'pull-request-checks',
        'queue-source-end-states',
      ]),
    );
  });

  it('names the script tests when the change touches scripts', () => {
    const pull = reviewedPullRequest({ path: 'scripts/tools/label.ts' });

    const result = pull.verify(pull.refresh());

    expect(result.status).toBe('left-to-github');
    expect(result.leftToGitHub[0]).toMatchObject({
      check: 'scriptTests',
      jobs: ['integration-test'],
    });
    expect(pull.scriptTestsRunner.calls).toHaveLength(0);
  });

  it.each<[string, RegExp, (pull: PullRequest) => Pair]>([
    [
      'the merge carries a hand edit',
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
      'a commit follows the merge',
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
      'nothing was merged since the review',
      /does not extend the last reviewed head/,
      (pull) => ({ base: pull.git('rev-parse', 'main'), head: pull.reviewedHead }),
    ],
    [
      'main stopped repeating a check on GitHub',
      /no longer repeats "Lint workspace"/,
      (pull) =>
        pull.refresh(WORKFLOW_PATH, workflow.replace('select-scope.ts --check lint\n', 'true\n')),
    ],
  ])('repeats every check when %s', (_, because, refresh) => {
    const pull = reviewedPullRequest();
    const pair = refresh(pull);

    expect(pull.verify(pair, { installRunner: stepRunner({}) })).toMatchObject({
      status: 'passed',
      reason: 'full-verifier-passed',
      refresh: { repeatedLocallyBecause: matching.stringMatching(because) },
      leftToGitHub: stepsOnlyGitHubRuns,
    });
    expect(pull.fullVerifier).toHaveBeenCalledOnce();
  });

  it.each([
    ['a money path file', 'orders/submit.ts', /money path module orders/],
    ['a custody file', 'keys/custody.ts', /custody module keys/],
    ['a file that money code imports', 'notes/shared.ts', /money path module orders/],
    ['what the exchange tests drive', 'tooling/verification-venue/src/venue.ts', /money flow/],
  ])('repeats every check when the change touches %s', (_, path, because) => {
    const pull = reviewedPullRequest({ path });

    expect(pull.verify(pull.refresh())).toMatchObject({
      status: 'passed',
      refresh: { repeatedLocallyBecause: matching.stringMatching(because) },
    });
    expect(pull.fullVerifier).toHaveBeenCalledOnce();
  });

  it('repeats every check when the reviewed head is unknown', () => {
    const pull = reviewedPullRequest();
    expect(pull.verify(pull.refresh(), { reviewedHead: 'missing' }).status).toBe('passed');
    expect(pull.fullVerifier).toHaveBeenCalledOnce();
  });

  it.each<[string, VerifyChangeOptions]>([
    ['type-aware-lint-failed', { typeAwareLintRunner: stepRunner({ status: 1 }) }],
    ['advised-commands-failed', { advisedCommandsRunner: stepRunner({ status: 1 }) }],
    [
      'authored-files-failed',
      { authoredFilesRunner: authoredFilesRunner(passingScan, { status: 1 }) },
    ],
  ])('fails when a check that GitHub does not repeat fails: %s', (reason, options) => {
    const pull = reviewedPullRequest();
    expect(pull.verify(pull.refresh(), options)).toMatchObject({ status: 'failed', reason });
  });

  it('proves a fix again on the refreshed pair', () => {
    const pull = reviewedPullRequest({ subject: 'fix: name the label' });
    const pair = pull.refresh();

    expect(pull.verify(pair)).toMatchObject({
      status: 'left-to-github',
      reviewFixProof: { ...pair, fixCommits: [pull.reviewedHead], verdict: 'proven' },
    });
    expect(pull.verify(pair, { fixProofRunner: pull.proof('not-reproduced') })).toMatchObject({
      status: 'failed',
      reason: 'fix-proof-failed',
      reviewFixProof: null,
    });
  });
});

describe('the checks that GitHub repeats', { timeout: 60_000 }, () => {
  const edited = (edit: (workflow: unknown) => void) => {
    const repo = repository();
    const changed: unknown = load(workflow);
    edit(changed);
    repo.write(WORKFLOW_PATH, dump(changed));
    return repeatProblem(repo.cwd);
  };
  const set = (target: unknown, key: string, value: unknown) => {
    assert(typeof target === 'object' && target !== null);
    Reflect.set(target, key, value);
  };
  const stepOf = (source: unknown, { job, step }: (typeof repeats)[number]) => {
    const steps = fieldOf(jobsOf(source, job), 'steps');
    assert(Array.isArray(steps));
    return steps.find((candidate: unknown) => fieldOf(candidate, 'name') === step?.name) as unknown;
  };

  it('all run on GitHub today, with the command that the local run uses', () => {
    expect(repeatProblem(workspaceRoot)).toBeUndefined();
    const manifest: unknown = JSON.parse(readFileSync(join(workspaceRoot, 'package.json'), 'utf8'));
    expect(fieldOf(fieldOf(manifest, 'scripts'), 'test:integration')).toBe(
      'vitest run --config tests/integration/vitest.config.ts',
    );
  });

  it.each(repeats)('are missed when the $job job is weakened', (repeat) => {
    const { job } = repeat;
    const why = new RegExp(`the ${job} job`);
    expect(edited((source) => set(jobsOf(source, job), 'if', 'false'))).toMatch(why);
    expect(edited((source) => set(jobsOf(source, job), 'continue-on-error', true))).toMatch(why);
    expect(edited((source) => set(jobsOf(source, job), 'env', { CI_AFFECTED: 'true' }))).toMatch(
      why,
    );
    expect(
      edited((source) =>
        repeat.requiredCheck
          ? set(jobsOf(source, job), 'name', 'Secrets')
          : set(
              jobsOf(source, 'pull-request-checks'),
              'needs',
              (fieldOf(jobsOf(source, 'pull-request-checks'), 'needs') as string[]).filter(
                (name) => name !== job,
              ),
            ),
      ),
    ).toMatch(why);
  });

  it.each(repeats.flatMap((repeat) => (repeat.step ? [[repeat.step.name, repeat] as const] : [])))(
    'are missed when "%s" is removed or weakened',
    (name, repeat) => {
      for (const [key, value] of [
        ['name', 'Something else'],
        ['if', 'always()'],
        ['continue-on-error', true],
        ['working-directory', 'docs'],
        ['env', { CI_AFFECTED: 'false', STENDAR_VERIFY_BUILD: 'installed' }],
        ['run', 'true'],
      ] as const) {
        expect(
          edited((source) => set(stepOf(source, repeat), key, value)),
          key,
        ).toContain(`no longer repeats "${name}"`);
      }
    },
  );

  it('stay owed in every evidence row that accepts a local result, and no gate reads that result', () => {
    const guide = readFileSync(
      join(workspaceRoot, '.agents/skills/warden-check/references/change-proof.md'),
      'utf8',
    );
    const row = (check: string) =>
      guide.split('\n').find((line) => line.startsWith(`| \`${check}\``)) ?? '';
    expect(row('full-source-verification')).toMatch(
      /`left-to-github`, which is not a pass, every check in `leftToGitHub` has passed in the jobs/,
    );
    expect(row('script-tests')).toMatch(/`left-to-github`, every \*\*Integration tests\*\* shard/);
    const gates = ['queue-admission', 'queue-gate', 'review-coverage', 'review-policy']
      .flatMap((gate) => repositoryImportClosure(`scripts/ci/${gate}.ts`))
      .filter((file) => file !== 'scripts/ci/verify-change.ts');
    const readers = gates.filter((file) =>
      /left-to-github|full-verifier-passed/.test(readFileSync(join(workspaceRoot, file), 'utf8')),
    );
    expect(gates).toContain('scripts/ci/queue-admission.ts');
    expect(readers).toEqual([]);
  });

  it('are never left by a command that does not name the reviewed head', () => {
    const { cwd, base } = repository();
    for (const refresh of [['--refresh-of'], ['--refresh', base], ['--refresh-of', base, base]]) {
      const { status, stdout } = spawnSync(
        process.execPath,
        [join(workspaceRoot, 'scripts/ci/verify-change.ts'), base, base, ...refresh],
        {
          cwd,
          encoding: 'utf8',
          env: {
            ...isolatedChildEnvironment(),
            PATH: process.env.PATH,
            STENDAR_VERIFY_EVIDENCE_DIR: join(cwd, '../evidence'),
          },
        },
      );
      expect(status).toBe(1);
      expect(JSON.parse(stdout)).toMatchObject({ reason: 'invalid-comparison', base: null });
    }
  });
});
