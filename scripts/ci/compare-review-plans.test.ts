import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { isolatedChildEnvironment } from '../../tests/isolated-home.ts';
import { compareReviewPlans } from './compare-review-plans.ts';
import { coveredBy, JudgmentStop } from './review-judgment.ts';
import { planChange } from './review-plan.ts';
import { requireReviewFixProof } from './prove-fix.ts';

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'review-plan-comparison-'));
  directories.push(dir);
  const repo = join(dir, 'source');
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      [
        '-c',
        'user.name=fixture',
        '-c',
        'user.email=fixture@localhost',
        '-c',
        'commit.gpgSign=false',
        '-C',
        repo,
        ...args,
      ],
      {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...isolatedChildEnvironment(), PATH: process.env.PATH },
      },
    ).trim();
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
  };
  const commit = (message: string) => {
    git('add', '.');
    git('commit', '-qm', message);
    return git('rev-parse', 'HEAD');
  };
  write('package.json', '{"name":"fixture","private":true}');
  write('pnpm-workspace.yaml', 'packages: []\n');
  write(
    'scripts/security/policy-root.json',
    JSON.stringify({ version: 1, protectedPaths: ['scripts/security/**'] }),
  );
  write(
    'scripts/ci/modules.json',
    JSON.stringify({
      modules: [
        { id: 'docs', roots: ['docs'] },
        { id: 'control-actions', roots: ['src/orders'], moneyPath: true },
        {
          id: 'root',
          roots: [
            '.claude',
            'AGENTS.md',
            'package.json',
            'pnpm-workspace.yaml',
            'scripts/ci',
            'scripts/security',
          ],
        },
      ],
    }),
  );
  git('init', '-q');
  const unplanned = commit('base');
  write('scripts/ci/review-plan.ts', '// previously deployed planner\n');
  const ancestor = commit('install planner');
  const guide = 'docs/src/content/docs/reference/demo.md';
  write(guide, 'guide\n');
  const head = commit('docs: add guide');
  git('switch', '--quiet', '--detach', ancestor);
  write('docs/src/content/docs/reference/formatting.md', 'independent edit\n');
  const base = commit('docs: add formatting guide');
  git('checkout', head, '--', guide);
  const candidate = commit('add guide');
  const reviewed = planChange({ repo, base, head });
  const queued = planChange({ repo, base, head: candidate });
  const artifact = (name: string, data: unknown) => {
    const path = join(dir, name);
    writeFileSync(path, JSON.stringify(data));
    return path;
  };
  const record = artifact('reviewed.json', reviewed);
  const pr = artifact('pr.json', reviewed);
  const queue = artifact('queue.json', queued);
  return {
    dir,
    repo,
    base,
    head,
    ancestor,
    unplanned,
    candidate,
    record,
    pr,
    queue,
    reviewed,
    queued,
    write,
    commit,
    artifact,
    git,
    guide,
    subject: [repo, base, head, record, pr],
  };
}

describe('protected plan comparison', { timeout: 30_000 }, () => {
  it.each([false, true])('keeps the PR fix proof across a feature squash (exempt %s)', (exempt) => {
    const { repo, git, base, write, commit, artifact } = fixture();
    git('switch', '--detach', base);
    write('src/orders/label.ts', 'export const label = "old";');
    commit('feat: label orders');
    const file = 'src/orders/label.test.ts';
    write('src/orders/label.ts', 'export const label = "order";');
    write(file, 'import { label } from "./label.ts";');
    const head = commit(
      'fix: correct the label' + (exempt ? '\n\nFix-Proof-Exemption: new entry point' : ''),
    );
    git('switch', '--detach', base);
    git('checkout', head, '--', 'src/orders');
    const candidate = commit('feat: label orders');
    const pr = planChange({ repo, base, head });
    const queue = planChange({ repo, base, head: candidate });
    expect(pr.checks).toContain('fix-proof');
    expect(queue.checks).not.toContain('fix-proof');
    const record = artifact('original.json', pr);
    const args = [
      'queue',
      repo,
      base,
      head,
      record,
      artifact('current.json', pr),
      candidate,
      artifact('squashed.json', queue),
    ];
    const compare = (json?: string) =>
      spawnSync(process.execPath, [resolve('scripts/ci/compare-review-plans.ts'), ...args], {
        encoding: 'utf8',
        env: {
          ...isolatedChildEnvironment(),
          PATH: process.env.PATH,
          STENDAR_REVIEW_FIX_PROOF: json,
        },
      });
    const required = { base, head, mergeBase: base };
    expect(compareReviewPlans(args)).toEqual({ status: 'plans-match', requiredPrProof: required });
    expect(compareReviewPlans(['pr', ...args.slice(1, 6)])).toMatchObject({
      requiredPrProof: required,
    });
    if (!exempt) {
      const missing = compare();
      expect(missing.status).toBe(1);
      expect(JSON.parse(missing.stdout)).toMatchObject({ status: 'verification-required' });
    }
    const assertion = {
      file,
      test: 'a reported test name absent from the changed file',
      base: ['assertion-failed', 'assertion-failed'],
      head: 'passed',
    };
    const proof = {
      base,
      head,
      fixCommits: [head],
      verdict: exempt ? 'exempt' : 'proven',
      exemptions: exempt ? ['new entry point'] : [],
      assertion: exempt ? null : assertion,
    };
    const accepted = compare(JSON.stringify(proof));
    expect(accepted.status, accepted.stdout).toBe(0);
    expect(JSON.parse(accepted.stdout)).toEqual({
      status: 'plans-match',
      requiredPrProof: required,
      fixProof: exempt ? 'matched-exemption' : 'reported-assertion',
    });
    for (const invalid of [
      { ...proof, base: head },
      { ...proof, head: candidate },
      { ...proof, fixCommits: [candidate] },
      { ...proof, exemptions: ['unrelated exemption'] },
      { ...proof, exemptions: exempt ? [] : ['new entry point'] },
      { ...proof, assertion: { ...assertion, test: ' ' } },
      { ...proof, verdict: exempt ? 'proven' : 'exempt', assertion: exempt ? assertion : null },
      { ...proof, assertion: { ...assertion, file: 'unrelated.test.ts' } },
      { ...proof, assertion: { ...assertion, base: ['assertion-failed'] } },
      { ...proof, assertion: { ...assertion, head: 'error' } },
    ]) {
      expect(() =>
        requireReviewFixProof(
          { cwd: repo, base, head, comparison: `${base}..${head}` },
          JSON.stringify(invalid),
        ),
      ).toThrow('fix proof');
    }
    if (!exempt) {
      const malformed = compare('private error text');
      expect(malformed.status).toBe(1);
      expect(malformed.stdout).not.toContain('private error text');
    }
  });

  it('replays both artifacts in the supplied repository when the queue and PR have different merge bases', () => {
    const { subject, candidate, queue, reviewed, queued, ancestor, base, git, dir } = fixture();
    const callerRepo = join(dir, 'caller.git');
    git('init', '-q', '--bare', callerRepo);
    expect(reviewed.mergeBase).toBe(ancestor);
    expect(queued.mergeBase).toBe(base);
    compareReviewPlans(['pr', ...subject]);
    const result = spawnSync(
      process.execPath,
      [resolve('scripts/ci/compare-review-plans.ts'), 'queue', ...subject, candidate, queue],
      {
        encoding: 'utf8',
        env: { ...isolatedChildEnvironment(), PATH: process.env.PATH, GIT_DIR: callerRepo },
      },
    );
    expect(result.status, result.stdout + result.stderr).toBe(0);
  });

  it('refuses bootstrap even if both files resemble a later planner output', () => {
    const { artifact, unplanned, repo, head } = fixture();
    const beforeRollout = artifact('bootstrap.json', planChange({ repo, base: unplanned, head }));
    expect(() =>
      compareReviewPlans(['pr', repo, unplanned, head, beforeRollout, beforeRollout]),
    ).toThrow('The base has no protected change planner');
  });

  it('requires each selected stage to supply its own review and CI evidence', () => {
    const { repo, base, head, record, dir, candidate, queue, subject } = fixture();
    expect(() => compareReviewPlans(['queue', ...subject])).toThrow('Usage');
    expect(() => compareReviewPlans(['pr', ...subject, candidate, queue])).toThrow('Usage');
    expect(() =>
      compareReviewPlans(['pr', repo, base, head, record, join(dir, 'missing')]),
    ).toThrow();
  });

  it('rejects false claims about either comparison in the reviewed record or CI artifacts', () => {
    const { reviewed, base, head, candidate, subject, pr, artifact } = fixture();
    for (const replacement of [
      { ...reviewed, version: 1 },
      { ...reviewed, head: base },
      { ...reviewed, reviewerCount: 2 },
      { ...reviewed, requiresFreshReview: true },
      { ...reviewed, verificationDepth: 2 },
      { ...reviewed, checks: [] },
      { ...reviewed, models: ['Pairing.tla'] },
      { status: 'bootstrap', base, head },
    ]) {
      artifact('pr.json', replacement);
      expect(() => compareReviewPlans(['pr', ...subject])).toThrow('Pull request CI plan differs');
    }
    artifact('pr.json', reviewed);
    artifact('reviewed.json', { ...reviewed, head: candidate });
    expect(() => compareReviewPlans(['pr', ...subject])).toThrow('Reviewed plan differs');
    artifact('reviewed.json', reviewed);
    expect(() => compareReviewPlans(['queue', ...subject, candidate, pr])).toThrow(
      'Merge queue CI plan differs',
    );
  });

  it('rejects a queue artifact for a candidate with added scope', () => {
    const { git, write, commit, artifact, repo, base, head, guide, reviewed, subject, queue } =
      fixture();
    git('switch', '--detach', base);
    git('checkout', head, '--', guide);
    write('AGENTS.md', 'Add an admission policy.\n');
    const expanded = commit('change queue scope');
    const largerPlan = planChange({ repo, base, head: expanded });
    expect(largerPlan.reviewerCount).toBe(1);
    expect(largerPlan.verificationDepth).toBeGreaterThan(reviewed.verificationDepth);
    artifact('queue.json', largerPlan);
    expect(() => compareReviewPlans(['queue', ...subject, expanded, queue])).toThrow(
      'paths, modes or contents changed',
    );
  });
});

describe('review carry-over', { timeout: 30_000 }, () => {
  it('classifies the target interval in the reviewed and prospective contexts', () => {
    const { repo, ancestor, base, head } = fixture();
    const targetContext = {
      reviewed: { base: ancestor, head },
      prospective: { base, head },
    };
    const requests: unknown[] = [];
    const result = compareReviewPlans(['carry', repo, ancestor, head, base, head], {
      plan: (request) => {
        requests.push(request);
        return { ...planChange(request), targetContext: request.targetContext };
      },
    });
    expect(result).toMatchObject({ eligible: true });
    expect(requests).toContainEqual({ repo, base: ancestor, head: base, targetContext });
  });

  it.each([
    'missing context',
    'different context',
    'different interval',
    'no plan',
    'unavailable context',
  ])('requires fresh review for intervening classification with %s', (problem) => {
    const { repo, ancestor, base, head } = fixture();
    const result = compareReviewPlans(['carry', repo, ancestor, head, base, head], {
      plan: (request) => {
        if (!request.targetContext) return planChange(request);
        if (problem === 'unavailable context') throw new Error('Fixture has no prospective tree');
        if (problem === 'no plan') return undefined;
        const plan = planChange(request);
        if (problem === 'missing context') {
          const { targetContext: _, ...incomplete } = plan;
          return incomplete;
        }
        if (problem === 'different interval') return { ...plan, head: ancestor };
        return {
          ...plan,
          targetContext: {
            ...request.targetContext,
            prospective: request.targetContext.reviewed,
          },
        };
      },
    });
    expect(result).toEqual({
      eligible: false,
      reason: 'The net target change could not be classified in both contexts',
    });
  });

  it.each([
    'missing context',
    'different context',
    'different interval',
    'no plan',
    'unavailable context',
    'fresh review',
  ])(
    'tells handoff whether an intervening change with %s needs a recheck or a new decision',
    (problem) => {
      const { repo, ancestor, base, head, record, pr } = fixture();
      const compare = () =>
        compareReviewPlans(['pr', repo, base, head, record, pr, '--reviewed', ancestor, head], {
          plan: (request) => {
            if (!request.targetContext) return planChange(request);
            if (problem === 'unavailable context')
              throw new Error('Fixture has no prospective tree');
            if (problem === 'no plan') return undefined;
            const plan = planChange(request);
            if (problem === 'fresh review') return { ...plan, requiresFreshReview: true };
            if (problem === 'missing context') {
              const { targetContext: _, ...incomplete } = plan;
              return incomplete;
            }
            if (problem === 'different interval') return { ...plan, head: ancestor };
            return {
              ...plan,
              targetContext: {
                ...request.targetContext,
                prospective: request.targetContext.reviewed,
              },
            };
          },
        });
      let stop: unknown;
      try {
        coveredBy(compare);
      } catch (error) {
        stop = error;
      }
      expect(stop).toBeInstanceOf(JudgmentStop);
      expect(stop).toMatchObject(
        problem === 'fresh review'
          ? { kind: 'stale', message: 'The net target change requires fresh review' }
          : {
              kind: 'unconfirmed',
              message: 'The net target change could not be classified in both contexts',
            },
      );
    },
  );

  it('refuses an extra reviewer obligation even if verification depth stays the same', () => {
    const { repo, ancestor, base, head } = fixture();
    const result = compareReviewPlans(['carry', repo, ancestor, head, base, head], {
      plan: (request) => {
        const plan = planChange(request);
        return request.base === base ? { ...plan, reviewerCount: 2 } : plan;
      },
    });
    expect(result).toEqual({
      eligible: false,
      reason: 'The change requires additional verification or review',
    });
  });

  it('retains the original assessment across an unrelated target change and clean merge', () => {
    const { repo, git, head, ancestor, base, artifact, candidate, queue } = fixture();
    expect(planChange({ repo, base: ancestor, head: base }).requiresFreshReview).toBe(false);
    git('switch', '--detach', head);
    git('merge', '--no-ff', '-m', 'merge target', base);
    const refreshed = git('rev-parse', 'HEAD');
    const old = artifact('prior.json', planChange({ repo, base: ancestor, head }));
    const current = artifact('pr.json', planChange({ repo, base, head: refreshed }));
    expect(compareReviewPlans(['carry', repo, ancestor, head, base, refreshed])).toMatchObject({
      eligible: true,
    });
    compareReviewPlans([
      'queue',
      repo,
      base,
      refreshed,
      old,
      current,
      candidate,
      queue,
      '--reviewed',
      ancestor,
      head,
    ]);
  });

  it('skips classifying an empty net change after a protected landing and revert', () => {
    const { repo, git, head, base, write, commit } = fixture();
    git('switch', '--detach', base);
    write('src/orders/pay.ts', 'export const pay = true;');
    const landed = commit('temporary order');
    git('revert', '--no-edit', landed);
    const reverted = git('rev-parse', 'HEAD');
    expect(compareReviewPlans(['carry', repo, base, head, reverted, head])).toMatchObject({
      eligible: true,
    });
  });

  it('refuses a whitespace-only edit after an unrelated target advance', () => {
    const { repo, ancestor, head, base, git, write, commit, guide } = fixture();
    git('switch', '--detach', head);
    git('merge', '--no-ff', '-m', 'merge target', base);
    write(guide, 'guide  \n');
    expect(
      compareReviewPlans(['carry', repo, ancestor, head, base, commit('edit guide')]),
    ).toMatchObject({ eligible: false });
  });

  it('refuses a net target change that changes a financial operation', () => {
    const { repo, git, base, head, write, commit } = fixture();
    git('switch', '--detach', base);
    write('src/orders/pay.ts', 'export const pay = true;');
    const advanced = commit('add order');
    expect(compareReviewPlans(['carry', repo, base, head, advanced, head])).toMatchObject({
      eligible: false,
    });
  });

  it('refuses a mode change even when the proposed file contents match', () => {
    const { repo, git, ancestor, head, base, guide } = fixture();
    git('switch', '--detach', head);
    git('merge', '--no-ff', '-m', 'merge target', base);
    git('update-index', '--chmod=+x', guide);
    git('commit', '-qm', 'make guide executable');
    expect(
      compareReviewPlans(['carry', repo, ancestor, head, base, git('rev-parse', 'HEAD')]),
    ).toMatchObject({ eligible: false });
  });

  it('refuses overlapping target paths even when an unmerged PR head did not move', () => {
    const { repo, git, base, head, write, commit, guide } = fixture();
    git('switch', '--detach', base);
    write(guide, 'other guide\n');
    const advanced = commit('concurrent guide');
    expect(compareReviewPlans(['carry', repo, base, head, advanced, head])).toMatchObject({
      eligible: false,
    });
  });

  it('refuses a new author head on an unchanged base even when the tree is identical', () => {
    const { repo, git, base, head } = fixture();
    git('switch', '--detach', head);
    git('commit', '--allow-empty', '-qm', 'new head');
    expect(
      compareReviewPlans(['carry', repo, base, head, base, git('rev-parse', 'HEAD')]),
    ).toMatchObject({ eligible: false });
  });

  it('refuses an unrelated replacement for the protected base', () => {
    const { repo, base, head, ancestor } = fixture();
    expect(compareReviewPlans(['carry', repo, base, head, ancestor, head])).toMatchObject({
      eligible: false,
    });
  });

  it('requires fresh CI evidence for an unchanged reviewed change instead of another review', () => {
    const { repo, base, head, record, dir } = fixture();
    const result = spawnSync(
      process.execPath,
      [
        resolve('scripts/ci/compare-review-plans.ts'),
        'pr',
        repo,
        base,
        head,
        record,
        join(dir, 'expired'),
      ],
      { encoding: 'utf8', env: { ...isolatedChildEnvironment(), PATH: process.env.PATH } },
    );
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('verification-required');
  });

  it('refuses a queue candidate with changed contents even if its plan has identical obligations', () => {
    const { repo, git, base, head, guide, write, commit } = fixture();
    git('switch', '--detach', base);
    write(guide, 'different contents\n');
    const altered = commit('queue');
    expect(compareReviewPlans(['candidate', repo, base, head, altered])).toMatchObject({
      eligible: false,
    });
  });
});

describe('queue rebuild', { timeout: 30_000 }, () => {
  it('accepts the new candidate only with its own CI artifact and trusted queue base', () => {
    const { repo, git, base, head, write, commit, guide, subject, queue, artifact } = fixture();
    git('switch', '--detach', base);
    write('docs/src/content/docs/update.md', 'update\n');
    const advanced = commit('docs: add page');
    git('checkout', head, '--', guide);
    const rebuilt = commit('queue reviewed change');
    const args = ['queue', ...subject, rebuilt, queue, '--queue-base', advanced];
    expect(() => compareReviewPlans(args)).toThrow('Merge queue CI plan differs');
    artifact('queue.json', planChange({ repo, base: advanced, head: rebuilt }));
    expect(compareReviewPlans(args)).toEqual({ status: 'plans-match' });
  });
});

describe('review and verification outcomes', { timeout: 30_000 }, () => {
  it('requires new reviews when the real queue base changed a financial operation', () => {
    const { git, base, head, write, commit, guide, subject, artifact, repo } = fixture();
    git('switch', '--detach', base);
    write('src/orders/pay.ts', 'export const pay = true;');
    const advanced = commit('change target orders');
    git('checkout', head, '--', guide);
    const queued = commit('queue reviewed change');
    const queue = artifact('queue.json', planChange({ repo, base: advanced, head: queued }));
    const result = spawnSync(
      process.execPath,
      [
        resolve('scripts/ci/compare-review-plans.ts'),
        'queue',
        ...subject,
        queued,
        queue,
        '--queue-base',
        advanced,
      ],
      { encoding: 'utf8', env: { ...isolatedChildEnvironment(), PATH: process.env.PATH } },
    );
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('review-required');
  });
});

describe('protected policy changes', { timeout: 30_000 }, () => {
  it('refuses to carry review across a change to agent settings on the target', () => {
    const { repo, git, base, head, write, commit } = fixture();
    git('switch', '--detach', base);
    write('.claude/settings.json', '{}');
    const advanced = commit('update agent settings');
    expect(compareReviewPlans(['carry', repo, base, head, advanced, head])).toEqual({
      eligible: false,
      reason: 'The net target change requires fresh review',
    });
  });

  it('requires fresh review when the target manifest drops its protected paths', () => {
    const { repo, git, base, head, write, commit } = fixture();
    git('switch', '--detach', base);
    write('scripts/security/policy-root.json', JSON.stringify({ version: 1, protectedPaths: [] }));
    const advanced = commit('update policy manifest');
    expect(compareReviewPlans(['carry', repo, base, head, advanced, head])).toEqual({
      eligible: false,
      reason: 'The protected change planner or an imported policy input changed',
    });
  });

  it('refuses to reinterpret earlier receipts under changed planner source dependencies', () => {
    const { repo, git, base, head, write, commit } = fixture();
    git('switch', '--detach', base);
    write('tests/isolated-home.ts', 'export const fixture = true;\n');
    const advanced = commit('update imported policy input');
    expect(compareReviewPlans(['carry', repo, base, head, advanced, head])).toEqual({
      eligible: false,
      reason: 'The protected change planner or an imported policy input changed',
    });
  });

  it('requires review when an identical source delta acquires an additional proof obligation', () => {
    const { repo, git, base, write, commit } = fixture();
    git('switch', '--detach', base);
    write('src/orders/label.ts', 'export const label = 42;\n');
    const head = commit('feat: add label');
    git('switch', '--detach', base);
    git('checkout', head, '--', 'src/orders/label.ts');
    const queued = commit('fix(cli): add label');
    expect(compareReviewPlans(['candidate', repo, base, head, queued])).toEqual({
      eligible: false,
      reason: 'The change requires additional verification or review',
    });
  });
});
