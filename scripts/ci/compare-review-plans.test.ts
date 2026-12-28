import { execFileSync, spawnSync } from 'node:child_process';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { isolatedChildEnvironment } from '../../tests/isolated-home.ts';
import { matching } from '../../tests/matchers.ts';
import { compareReviewPlans } from './compare-review-plans.ts';
import { planChange } from './review-plan.ts';
import { requireReviewFixProof } from './prove-fix.ts';

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

const shared = mkdtempSync(join(tmpdir(), 'comparison-history-'));
afterAll(() => rmSync(shared, { recursive: true, force: true }));
let history:
  | {
      unplanned: string;
      ancestor: string;
      head: string;
      base: string;
      candidate: string;
      reviewed: ReturnType<typeof planChange>;
      queued: ReturnType<typeof planChange>;
    }
  | undefined;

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
  const guide = 'docs/src/content/docs/reference/demo.md';
  if (history) {
    cpSync(join(shared, 'repo'), repo, { recursive: true });
  } else {
    write('package.json', '{"name":"fixture","private":true}');
    write('pnpm-workspace.yaml', "packages:\n  - 'docs'\n  - 'notes'\n");
    write('pnpm-lock.yaml', "lockfileVersion: '9.0'\n");
    write('docs/package.json', '{"name":"@fixture/docs","private":true}');
    write('notes/package.json', '{"name":"@fixture/notes","private":true}');
    write(
      'scripts/security/policy-root.json',
      JSON.stringify({ version: 1, protectedPaths: ['scripts/security/**'] }),
    );
    write(
      'scripts/ci/modules.json',
      JSON.stringify({
        modules: [
          { id: 'docs', roots: ['docs'] },
          { id: 'notes', roots: ['notes'] },
          { id: 'control-actions', roots: ['src/orders'], moneyPath: true },
          { id: 'cli', roots: ['interfaces/cli'] },
          {
            id: 'root',
            roots: [
              '.claude',
              'AGENTS.md',
              'package.json',
              'pnpm-lock.yaml',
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
    write(guide, 'guide\n');
    const head = commit('docs: add guide');
    git('switch', '--quiet', '--detach', ancestor);
    write('notes/formatting.md', 'independent edit\n');
    const base = commit('docs: add formatting guide');
    git('checkout', head, '--', guide);
    const candidate = commit('add guide');
    const reviewed = planChange({ repo, base, head });
    const queued = planChange({ repo, base, head: candidate });
    cpSync(repo, join(shared, 'repo'), { recursive: true });
    history = { unplanned, ancestor, head, base, candidate, reviewed, queued };
  }
  const { unplanned, ancestor, head, base, candidate, reviewed, queued } = structuredClone(history);
  const artifact = (name: string, data: unknown) => {
    const path = join(dir, name);
    writeFileSync(path, JSON.stringify(data));
    return path;
  };
  const refresh = (target: string) => {
    git('switch', '--quiet', '--detach', head);
    git('merge', '--quiet', '--no-ff', '-m', 'merge target', target);
    return git('rev-parse', 'HEAD');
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
    refresh,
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
          NODE_COMPILE_CACHE: join(shared, 'node-cache'),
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
    const { repo, ancestor, base, head, refresh } = fixture();
    const refreshed = refresh(base);
    const targetContext = {
      reviewed: { base: ancestor, head },
      prospective: { base, head: refreshed },
    };
    const requests: unknown[] = [];
    const result = compareReviewPlans(['carry', repo, ancestor, head, base, refreshed], {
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
    const { repo, ancestor, base, head, refresh } = fixture();
    const result = compareReviewPlans(['carry', repo, ancestor, head, base, refresh(base)], {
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

  it('refuses an extra reviewer obligation even if verification depth stays the same', () => {
    const { repo, ancestor, base, head, refresh } = fixture();
    const result = compareReviewPlans(['carry', repo, ancestor, head, base, refresh(base)], {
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
    const { repo, git, base, head, write, commit, refresh } = fixture();
    git('switch', '--detach', base);
    write('src/orders/pay.ts', 'export const pay = true;');
    const advanced = commit('add order');
    expect(compareReviewPlans(['carry', repo, base, head, advanced, refresh(advanced)])).toEqual({
      eligible: false,
      reason:
        'The net target change is coupled to the reviewed change: src/orders/pay.ts changes the money-path or custody module control-actions in the reviewed tree',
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
    write('notes/update.md', 'update\n');
    const advanced = commit('docs: add page');
    git('checkout', head, '--', guide);
    const rebuilt = commit('queue reviewed change');
    const args = ['queue', ...subject, rebuilt, queue, '--queue-base', advanced];
    expect(() => compareReviewPlans(args)).toThrow('Merge queue CI plan differs');
    artifact('queue.json', planChange({ repo, base: advanced, head: rebuilt }));
    expect(compareReviewPlans(args)).toEqual({ status: 'plans-match' });
  });
});

describe('queue behind other changes', { timeout: 30_000 }, () => {
  it('needs the live main commit before it accepts a recorded group tree', () => {
    const { repo, git, base, head, write, commit, guide, subject, artifact } = fixture();
    git('switch', '--detach', base);
    write('docs/src/content/docs/reference/other.md', 'other\n');
    const ahead = commit('docs: add page');
    git('checkout', head, '--', guide);
    const candidate = commit('queue reviewed change');
    const queue = artifact('queue.json', planChange({ repo, base, head: candidate }));
    const queued = ['queue', ...subject, candidate, queue, '--queue-base', ahead];
    const tree = ['--group-tree', git('rev-parse', `${ahead}^{tree}`)];
    expect(compareReviewPlans([...queued, '--main', base, ...tree])).toEqual({
      status: 'plans-match',
    });
    expect(() => compareReviewPlans([...queued, ...tree])).toThrow('Usage');
    expect(() => compareReviewPlans([...queued, '--main', base])).toThrow(
      'was not reviewed on top of',
    );
    expect(() => compareReviewPlans([...queued, '--main', candidate, ...tree])).toThrow(
      'which is not a main commit',
    );
    artifact('queue.json', planChange({ repo, base: ahead, head: candidate }));
    expect(() => compareReviewPlans([...queued, '--main', base, ...tree])).toThrow(
      'which is not a main commit',
    );
  });

  function group(
    aheadPath: string,
    own: { path: string; reviewed: string; queued: string },
    { altered = false } = {},
  ) {
    const { repo, git, base, write, commit, artifact } = fixture();
    git('switch', '--detach', base);
    write(own.path, 'export const label = 42;\n');
    const head = commit(own.reviewed);
    git('switch', '--detach', base);
    write(aheadPath, 'export const other = 1;\n');
    const ahead = commit('feat: add the change ahead');
    git('checkout', head, '--', own.path);
    if (altered) write(own.path, 'export const label = 43;\n');
    const candidate = commit(own.queued);
    const pr = artifact('own.json', planChange({ repo, base, head }));
    const queue = artifact('queue.json', planChange({ repo, base, head: candidate }));
    const args = ['queue', repo, base, head, pr, pr, candidate, queue, '--queue-base', ahead];
    const tree = git('rev-parse', `${ahead}^{tree}`);
    return {
      reviewers: planChange({ repo, base, head: candidate }).reviewerCount,
      judge: () => compareReviewPlans([...args, '--main', base, '--group-tree', tree]),
      judgeLanded: ({ recorded }: { readonly recorded: boolean }) => {
        artifact('queue.json', planChange({ repo, base: ahead, head: candidate }));
        const record = recorded ? ['--group-tree', tree] : [];
        return compareReviewPlans([...args, '--main', ahead, ...record]);
      },
    };
  }
  const own = { path: 'docs/src/label.ts', reviewed: 'feat: add label', queued: 'feat: add label' };

  it('refuses a group whose change gains an obligation in the queue', () => {
    const unchanged = group('notes/src/other.ts', own);
    expect(unchanged.judge()).toEqual({ status: 'plans-match' });
    const grown = group('notes/src/other.ts', { ...own, queued: 'fix: add label' });
    expect(grown.reviewers).toBe(1);
    expect(grown.judge).toThrow('The change requires additional verification or review');
  });

  it('refuses a group that needs two reviewers for a change outside money modules', () => {
    const plain = group('interfaces/cli/src/integration/output.ts', own);
    expect(plain.judge()).toEqual({ status: 'plans-match' });
    const store = 'interfaces/cli/src/integration/credential-store.ts';
    for (const dual of [group(store, own), group('notes/src/other.ts', { ...own, path: store })]) {
      expect(dual.reviewers).toBe(2);
      expect(dual.judge).toThrow('A change in this group needs two reviewers, so it lands alone');
    }
  });

  it('accepts what the review alone covers once the ones ahead have landed, recorded group or not', () => {
    const store = 'interfaces/cli/src/integration/credential-store.ts';
    const dual = group('notes/src/other.ts', { ...own, path: store });
    expect(dual.judge).toThrow('needs two reviewers');
    expect(dual.judgeLanded({ recorded: false })).toEqual({ status: 'plans-match' });
    expect(dual.judgeLanded({ recorded: true })).toEqual({ status: 'plans-match' });
  });

  it('accepts a recorded group once the ones ahead have landed, where the review alone does not carry', () => {
    const coupled = group('docs/src/other.ts', own);
    expect(() => coupled.judgeLanded({ recorded: false })).toThrow(
      'is coupled to the reviewed change',
    );
    expect(coupled.judgeLanded({ recorded: true })).toEqual({ status: 'plans-match' });
  });

  it('names a changed queue commit once, whichever ways could have covered it', () => {
    const changed = group('docs/src/other.ts', own, { altered: true });
    for (const judge of [changed.judge, () => changed.judgeLanded({ recorded: true })])
      expect(judge).toThrow(/^The reviewed paths, modes or contents changed$/);
  });

  it('keeps money out of a group even when the changes ahead undo each other', () => {
    const { repo, git, base, write, commit, artifact } = fixture();
    git('switch', '--detach', base);
    write('src/orders/guide.md', 'guide\n');
    const head = commit('docs: add guide');
    git('switch', '--detach', base);
    write('notes/src/other.ts', 'export const other = 1;\n');
    const ahead = commit('feat: add the change ahead');
    git('revert', '--no-edit', ahead);
    const undone = git('rev-parse', 'HEAD');
    git('checkout', head, '--', 'src/orders/guide.md');
    const candidate = commit('docs: add guide');
    const pr = artifact('own.json', planChange({ repo, base, head }));
    const queue = artifact('queue.json', planChange({ repo, base, head: candidate }));
    const args = ['queue', repo, base, head, pr, pr, candidate, queue, '--queue-base', undone];
    const tree = git('rev-parse', `${base}^{tree}`);
    expect(() => compareReviewPlans([...args, '--main', base, '--group-tree', tree])).toThrow(
      'src/orders/guide.md touches money',
    );
  });

  it('keeps a file out of a group when only one side of it marks the module as money', () => {
    const { repo, git, base, head, guide, subject, write, commit, artifact } = fixture();
    const { modules } = JSON.parse(git('show', `${base}:scripts/ci/modules.json`)) as {
      modules: { id: string; roots: string[]; moneyPath?: boolean }[];
    };
    const remarked = (from: string, to: string) =>
      JSON.stringify({
        modules: modules.map(({ id, roots }) => ({
          id,
          roots,
          ...(id === to || (id === 'control-actions' && from !== id) ? { moneyPath: true } : {}),
        })),
      });
    for (const [map, file] of [
      [remarked('control-actions', 'notes'), 'src/orders/guide.md'],
      [remarked('', 'notes'), 'notes/guide.md'],
    ] as const) {
      git('switch', '--detach', base);
      write('scripts/ci/modules.json', map);
      write(file, 'guide\n');
      const ahead = commit('docs: move the money mark');
      git('checkout', head, '--', guide);
      const candidate = commit('queue reviewed change');
      const queue = artifact('queue.json', planChange({ repo, base, head: candidate }));
      const tree = git('rev-parse', `${ahead}^{tree}`);
      const args = ['queue', ...subject, candidate, queue, '--queue-base', ahead];
      expect(() => compareReviewPlans([...args, '--main', base, '--group-tree', tree])).toThrow(
        `${file} touches money`,
      );
    }
  });

  it('accepts a carried pass in a group, whatever landed before the group', () => {
    const { repo, git, base, head, guide, write, commit, artifact, refresh, record } = fixture();
    git('switch', '--detach', base);
    write('interfaces/cli/src/integration/credential-store.ts', 'export const store = 1;\n');
    const landed = commit('feat: add store');
    const refreshed = refresh(landed);
    git('switch', '--detach', landed);
    write('scripts/security/policy-root.json', '{"version":1,"protectedPaths":[]}');
    write('notes/other.md', 'other\n');
    const ahead = commit('docs: add the change ahead');
    git('checkout', head, '--', guide);
    const candidate = commit('queue reviewed change');
    const pr = artifact('current.json', planChange({ repo, base: landed, head: refreshed }));
    const queue = artifact('queue.json', planChange({ repo, base: landed, head: candidate }));
    const args = ['queue', repo, landed, refreshed, record, pr, candidate, queue];
    const pins = ['--reviewed', base, head, '--queue-base', ahead, '--main', landed];
    const tree = ['--group-tree', git('rev-parse', `${ahead}^{tree}`)];
    expect(compareReviewPlans([...args, ...pins, ...tree])).toEqual({ status: 'plans-match' });
    expect(() => compareReviewPlans([...args, ...pins])).toThrow('was not reviewed on top of');
  });

  it('gives both reasons when neither the review alone nor the group covers the queue', () => {
    const money = group('src/orders/other.ts', own);
    const judge = () => money.judgeLanded({ recorded: true });
    expect(judge).toThrow('changes the money-path or custody module control-actions');
    expect(judge).toThrow(
      'src/orders/other.ts touches money, so the change that holds it lands alone',
    );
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
    const { repo, git, base, head, write, commit, refresh } = fixture();
    git('switch', '--detach', base);
    write('.claude/settings.json', '{}');
    const advanced = commit('update agent settings');
    expect(compareReviewPlans(['carry', repo, base, head, advanced, refresh(advanced)])).toEqual({
      eligible: false,
      reason:
        'The net target change updates the repository-wide policy input .claude/settings.json',
    });
  });

  it('requires fresh review when the target manifest drops its protected paths', () => {
    const { repo, git, base, head, write, commit, refresh } = fixture();
    git('switch', '--detach', base);
    write('scripts/security/policy-root.json', JSON.stringify({ version: 1, protectedPaths: [] }));
    const advanced = commit('update policy manifest');
    expect(compareReviewPlans(['carry', repo, base, head, advanced, refresh(advanced)])).toEqual({
      eligible: false,
      reason: 'The protected change planner or an imported policy input changed',
    });
  });

  it('refuses to reinterpret earlier receipts under changed planner source dependencies', () => {
    const { repo, git, base, head, write, commit, refresh } = fixture();
    git('switch', '--detach', base);
    write('tests/isolated-home.ts', 'export const fixture = true;\n');
    const advanced = commit('update imported policy input');
    expect(compareReviewPlans(['carry', repo, base, head, advanced, refresh(advanced)])).toEqual({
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

function workspaceFixture() {
  const { dir, repo, git, write, commit, artifact } = fixture();
  write('pnpm-workspace.yaml', "packages:\n  - 'apps/*'\n");
  write('apps/cli/package.json', '{"name":"@fixture/cli","private":true}');
  write(
    'apps/runtime/package.json',
    JSON.stringify({
      name: '@fixture/runtime',
      private: true,
      devDependencies: {
        sqlite: 'npm:better-sqlite3-multiple-ciphers@13.0.3',
        'local-helper': 'link:../../vendor/helper',
        'cli-alias': 'npm:@fixture/cli@0.0.0',
        unlocked: '^1.0.0',
        kv: '1.0.0',
      },
    }),
  );
  write(
    'pnpm-lock.yaml',
    [
      "lockfileVersion: '9.0'",
      'importers:',
      '  apps/runtime:',
      '    devDependencies:',
      '      sqlite:',
      '        specifier: npm:better-sqlite3-multiple-ciphers@13.0.3',
      '        version: better-sqlite3-multiple-ciphers@13.0.3',
      '      local-helper:',
      '        specifier: link:../../vendor/helper',
      '        version: link:../../vendor/helper',
      '      cli-alias:',
      '        specifier: npm:@fixture/cli@0.0.0',
      "        version: '@fixture/cli@0.0.0'",
      '      kv:',
      '        specifier: 1.0.0',
      '        version: 1.0.0',
      'snapshots:',
      '  kv@1.0.0: {}',
      '  better-sqlite3-multiple-ciphers@13.0.3: {}',
      'packages:',
      '  kv@1.0.0:',
      `    resolution: {integrity: sha512-${'C'.repeat(86)}==}`,
      '  better-sqlite3-multiple-ciphers@13.0.3:',
      `    resolution: {integrity: sha512-${'A'.repeat(86)}==}`,
      "  '@fixture/cli@0.0.0':",
      `    resolution: {integrity: sha512-${'B'.repeat(86)}==}`,
      '',
    ].join('\n'),
  );
  write(
    'scripts/ci/modules.json',
    JSON.stringify({
      modules: [
        { id: 'docs', roots: ['docs'] },
        { id: 'control-actions', roots: ['src/orders'], moneyPath: true },
        { id: 'cli', roots: ['apps/cli/package.json', 'apps/cli/src', 'apps/cli/tests'] },
        { id: 'runtime', roots: ['apps/runtime/package.json', 'apps/runtime/src'] },
        {
          id: 'local-runtime-redesign-tests',
          roots: ['apps/runtime/tests/redesign', 'apps/cli/redesign'],
        },
        {
          id: 'root',
          roots: [
            '.agents',
            '.claude',
            '.github',
            '.nvmrc',
            'AGENTS.md',
            'package.json',
            'pnpm-lock.yaml',
            'pnpm-workspace.yaml',
            'scripts/ci',
            'scripts/security',
            'tests',
            'tsconfig.json',
          ],
        },
      ],
    }),
  );
  write('apps/cli/src/label.ts', 'export const label = "order";\n');
  write('apps/runtime/src/clock.ts', 'export const now = () => 0;\n');
  write('apps/runtime/src/bridge.ts', "export { label } from '../../cli/src/label.ts';\n");
  write('apps/runtime/tests/redesign/support.ts', 'export const step = 1;\n');
  write(
    'apps/runtime/tests/redesign/freeze.test.ts',
    "import { now } from '../../src/clock.ts';\n",
  );
  const base = commit('workspace packages');
  write('apps/cli/src/label.ts', 'export const label = "orders";\n');
  const head = commit('cli: rename the label');
  git('switch', '--quiet', '--detach', base);
  const land = (change: () => void) => {
    git('switch', '--quiet', '--detach', base);
    change();
    const advanced = commit('main advances');
    git('switch', '--quiet', '--detach', head);
    git('merge', '--quiet', '--no-ff', '-m', 'merge main', advanced);
    return { advanced, refreshed: git('rev-parse', 'HEAD') };
  };
  const carry = ({ advanced, refreshed }: { advanced: string; refreshed: string }) =>
    compareReviewPlans(['carry', repo, base, head, advanced, refreshed]);
  return { dir, repo, git, write, commit, artifact, base, head, land, carry };
}

const freezeTest = 'apps/runtime/tests/redesign/freeze.test.ts';

describe('uncoupled main refresh', { timeout: 60_000 }, () => {
  it('carries the review across an unrelated integration test that needs fresh review on its own', () => {
    const { repo, write, base, head, land, carry, artifact } = workspaceFixture();
    const refresh = land(() =>
      write(
        freezeTest,
        "import { now } from '../../src/clock.ts';\nexport const frozen = now();\n",
      ),
    );
    const interval = planChange({ repo, base, head: refresh.advanced });
    expect(interval.requiresFreshReview).toBe(true);
    expect(interval.reasons).toContainEqual({
      rule: 'integration-boundary',
      path: freezeTest,
      side: 'head',
    });
    expect(carry(refresh)).toEqual({
      eligible: true,
      reason: 'The reviewed change and obligations are covered',
    });
    const reviewedPlan = artifact('reviewed.json', planChange({ repo, base, head }));
    const prPlan = artifact(
      'pr.json',
      planChange({ repo, base: refresh.advanced, head: refresh.refreshed }),
    );
    expect(
      compareReviewPlans([
        'pr',
        repo,
        refresh.advanced,
        refresh.refreshed,
        reviewedPlan,
        prPlan,
        '--reviewed',
        base,
        head,
      ]),
    ).toEqual({ status: 'plans-match' });
  });

  it('carries the review across an unrelated source change that needs no fresh review on its own', () => {
    const { repo, write, base, land, carry } = workspaceFixture();
    const refresh = land(() => write('apps/runtime/src/clock.ts', 'export const now = () => 1;\n'));
    expect(planChange({ repo, base, head: refresh.advanced }).requiresFreshReview).toBe(false);
    expect(carry(refresh)).toEqual({
      eligible: true,
      reason: 'The reviewed change and obligations are covered',
    });
  });

  it('requires fresh review when a target change that needs no fresh review shares a module', () => {
    const { repo, git, base, head, write, commit } = fixture();
    git('switch', '--detach', base);
    write('docs/src/content/docs/reference/other.md', 'other guide\n');
    const advanced = commit('docs: add another guide');
    git('switch', '--detach', head);
    git('merge', '--no-ff', '-m', 'merge target', advanced);
    expect(planChange({ repo, base, head: advanced }).requiresFreshReview).toBe(false);
    expect(
      compareReviewPlans(['carry', repo, base, head, advanced, git('rev-parse', 'HEAD')]),
    ).toEqual({
      eligible: false,
      reason:
        'The net target change is coupled to the reviewed change: docs/src/content/docs/reference/other.md and docs/src/content/docs/reference/demo.md share the module docs in the reviewed tree',
    });
  });

  it('requires fresh review when the refreshed history edits the change and undoes it', () => {
    const { repo, git, write, commit, base, head } = workspaceFixture();
    git('switch', '--quiet', '--detach', base);
    write(freezeTest, 'export const frozen = 1;\n');
    const advanced = commit('main advances');
    git('switch', '--quiet', '--detach', head);
    write('apps/cli/src/label.ts', 'export const label = "temporary";\n');
    const edit = commit('cli: try another label');
    git('revert', '--no-edit', edit);
    git('merge', '--quiet', '--no-ff', '-m', 'merge main', advanced);
    const refreshed = git('rev-parse', 'HEAD');
    expect(git('diff', `${base}..${head}`)).toBe(git('diff', `${advanced}..${refreshed}`));
    expect(compareReviewPlans(['carry', repo, base, head, advanced, refreshed])).toEqual({
      eligible: false,
      reason: matching.stringMatching(
        /^The proposed head is not a clean refresh: Commit [0-9a-f]{40} is not a merge of main$/,
      ),
    });
  });

  it.each([
    ['.github/workflows/ci.yml', 'GitHub'],
    ['pnpm-lock.yaml', 'dependency'],
    ['.nvmrc', 'dependency'],
    ['package.json', 'dependency'],
    ['tsconfig.json', 'toolchain'],
    ['scripts/security/scan.ts', 'toolchain'],
    ['AGENTS.md', 'policy'],
    ['.agents/skills/review/SKILL.md', 'policy'],
    ['tests/shared-helper.ts', 'shared test'],
    ['tooling/verify-stendar/src/run.ts', 'shared test'],
    ['.github/CODEOWNERS', 'GitHub'],
    ['patches/sqlite.patch', 'dependency'],
    ['.oxfmtrc.json', 'toolchain'],
    ['scripts/lint/rule.ts', 'toolchain'],
    ['formal/Model.tla', 'toolchain'],
    ['CONTRIBUTING.md', 'policy'],
    ['.claude/settings.json', 'policy'],
    ['scripts/ci/modules.json', 'review or admission policy'],
    ['scripts/ci/integration-selection.json', 'review or admission policy'],
    ['tests/integration/flow.test.ts', 'review or admission policy'],
    ['apps/cli/vitest.config.ts', 'review or admission policy'],
  ])('requires fresh review when main changes the repository-wide input %s', (path, input) => {
    const { repo, write, land, carry } = workspaceFixture();
    const refresh = land(() => {
      write(
        freezeTest,
        "import { now } from '../../src/clock.ts';\nexport const frozen = now();\n",
      );
      write(
        path,
        path === 'package.json'
          ? '{"name":"fixture","private":false}'
          : path === 'scripts/ci/modules.json'
            ? readFileSync(join(repo, path), 'utf8').replace('"cli"', '"cli-app"')
            : 'changed\n',
      );
    });
    expect(carry(refresh)).toEqual({
      eligible: false,
      reason: `The net target change updates the repository-wide ${input} input ${path}`,
    });
  });

  it('requires fresh review when main shares a module with the reviewed paths', () => {
    const { write, commit, git, repo, base, land } = workspaceFixture();
    git('switch', '--quiet', '--detach', base);
    write('apps/cli/redesign/flow.ts', 'export const flow = 2;\n');
    const head = commit('cli: add a redesign flow');
    const refresh = land(() => write(freezeTest, 'export const frozen = 1;\n'));
    git('switch', '--quiet', '--detach', head);
    git('merge', '--quiet', '--no-ff', '-m', 'merge main', refresh.advanced);
    expect(
      compareReviewPlans(['carry', repo, base, head, refresh.advanced, git('rev-parse', 'HEAD')]),
    ).toEqual({
      eligible: false,
      reason: `The net target change is coupled to the reviewed change: ${freezeTest} and apps/cli/redesign/flow.ts share the module local-runtime-redesign-tests in the reviewed tree`,
    });
  });

  it('requires fresh review when main shares a workspace package with the reviewed paths', () => {
    const { write, commit, git, repo, base, land } = workspaceFixture();
    git('switch', '--quiet', '--detach', base);
    write('apps/runtime/src/clock.ts', 'export const now = () => 1;\n');
    const head = commit('runtime: start the clock at one');
    const refresh = land(() =>
      write(freezeTest, "import { step } from './support.ts';\nexport const frozen = step;\n"),
    );
    git('switch', '--quiet', '--detach', head);
    git('merge', '--quiet', '--no-ff', '-m', 'merge main', refresh.advanced);
    expect(
      compareReviewPlans(['carry', repo, base, head, refresh.advanced, git('rev-parse', 'HEAD')]),
    ).toEqual({
      eligible: false,
      reason: `The net target change is coupled to the reviewed change: ${freezeTest} and apps/runtime/src/clock.ts share the workspace package apps/runtime in the reviewed tree`,
    });
  });

  it.each([
    [
      'main newly imports a reviewed path',
      "import { label } from '../../../cli/src/label.ts';\nexport const frozen = label;\n",
      `${freezeTest} imports apps/cli/src/label.ts in the prospective tree`,
    ],
    [
      'main reaches a reviewed path through another file',
      "import { label } from '../../src/bridge.ts';\nexport const frozen = label;\n",
      `${freezeTest} imports apps/cli/src/label.ts in the prospective tree`,
    ],
  ])('requires fresh review when %s', (_, source, coupling) => {
    const { write, land, carry } = workspaceFixture();
    const refresh = land(() => write(freezeTest, source));
    expect(carry(refresh)).toEqual({
      eligible: false,
      reason: `The net target change is coupled to the reviewed change: ${coupling}`,
    });
  });

  it('requires fresh review when main drops an import edge that the reviewed tree still had', () => {
    const { write, commit, git, repo, base } = workspaceFixture();
    git('switch', '--quiet', '--detach', base);
    write(freezeTest, "import { label } from '../../../cli/src/label.ts';\n");
    const start = commit('redesign: check the label');
    write('apps/cli/src/label.ts', 'export const label = "orders";\n');
    const head = commit('cli: rename the label');
    git('switch', '--quiet', '--detach', start);
    write(freezeTest, 'export const frozen = 1;\n');
    const advanced = commit('redesign: stop checking the label');
    git('switch', '--quiet', '--detach', head);
    git('merge', '--quiet', '--no-ff', '-m', 'merge main', advanced);
    expect(base).not.toBe(start);
    expect(
      compareReviewPlans(['carry', repo, start, head, advanced, git('rev-parse', 'HEAD')]),
    ).toEqual({
      eligible: false,
      reason: `The net target change is coupled to the reviewed change: ${freezeTest} imports apps/cli/src/label.ts in the reviewed tree`,
    });
  });

  it('requires fresh review when a reviewed path imports a file that main changed', () => {
    const { write, commit, git, repo, base, land } = workspaceFixture();
    git('switch', '--quiet', '--detach', base);
    write(
      'apps/cli/tests/steps.test.ts',
      "import { step } from '../../runtime/tests/redesign/support.ts';\n",
    );
    const head = commit('cli: count redesign steps');
    const refresh = land(() =>
      write('apps/runtime/tests/redesign/support.ts', 'export const step = 2;\n'),
    );
    git('switch', '--quiet', '--detach', head);
    git('merge', '--quiet', '--no-ff', '-m', 'merge main', refresh.advanced);
    expect(
      compareReviewPlans(['carry', repo, base, head, refresh.advanced, git('rev-parse', 'HEAD')]),
    ).toEqual({
      eligible: false,
      reason:
        'The net target change is coupled to the reviewed change: apps/cli/tests/steps.test.ts imports apps/runtime/tests/redesign/support.ts in the reviewed tree',
    });
  });

  it('requires fresh review when main loads modules it cannot name statically', () => {
    const { write, land, carry } = workspaceFixture();
    const refresh = land(() =>
      write(
        freezeTest,
        'const name = process.env.STEP ?? "";\nexport const step = await import(name);\n',
      ),
    );
    expect(carry(refresh)).toEqual({
      eligible: false,
      reason: `The net target change is coupled to the reviewed change: the imports of ${freezeTest} could not be classified in the prospective tree`,
    });
  });

  it('carries the review when main imports a package the lockfile pins to the registry', () => {
    const { write, land, carry } = workspaceFixture();
    const refresh = land(() =>
      write(freezeTest, "import store from 'kv';\nexport const db = store;\n"),
    );
    expect(carry(refresh)).toEqual({
      eligible: true,
      reason: 'The reviewed change and obligations are covered',
    });
  });

  it.each(['sqlite', 'local-helper', 'cli-alias', 'unlocked', 'undeclared'])(
    'requires fresh review when main imports the %s package that the lockfile does not pin to the registry',
    (name) => {
      const { write, land, carry } = workspaceFixture();
      const refresh = land(() =>
        write(freezeTest, `import helper from '${name}';\nexport const help = helper;\n`),
      );
      expect(carry(refresh)).toEqual({
        eligible: false,
        reason: `The net target change is coupled to the reviewed change: the imports of ${freezeTest} could not be classified in the prospective tree`,
      });
    },
  );

  it('requires fresh review when main imports a reviewed path through a package re-export', () => {
    const { write, commit, git, repo, base } = workspaceFixture();
    git('switch', '--quiet', '--detach', base);
    write('apps/runtime/src/database.ts', "export { default as Database } from 'kv';\n");
    const start = commit('runtime: expose the database');
    write(
      'apps/runtime/src/database.ts',
      "export { default as Database } from 'kv';\nexport const kind = 1;\n",
    );
    const head = commit('runtime: name the database kind');
    git('switch', '--quiet', '--detach', start);
    write(
      'apps/cli/src/open.ts',
      "import { Database } from '../../runtime/src/database.ts';\nexport const open = Database;\n",
    );
    const advanced = commit('cli: open the database');
    git('switch', '--quiet', '--detach', head);
    git('merge', '--quiet', '--no-ff', '-m', 'merge main', advanced);
    expect(
      compareReviewPlans(['carry', repo, start, head, advanced, git('rev-parse', 'HEAD')]),
    ).toEqual({
      eligible: false,
      reason:
        'The net target change is coupled to the reviewed change: apps/cli/src/open.ts imports apps/runtime/src/database.ts in the prospective tree',
    });
  });

  it('requires fresh review when a declaration file on main imports a reviewed path', () => {
    const { write, land, carry } = workspaceFixture();
    const types = 'apps/runtime/tests/redesign/labels.d.ts';
    const refresh = land(() => {
      write(freezeTest, 'export const frozen = 1;\n');
      write(
        types,
        "import type { label } from '../../../cli/src/label.ts';\nexport type Label = typeof label;\n",
      );
    });
    expect(carry(refresh)).toEqual({
      eligible: false,
      reason: `The net target change is coupled to the reviewed change: ${types} imports apps/cli/src/label.ts in the prospective tree`,
    });
  });

  it('requires fresh review when a file that main reaches loads modules it cannot name statically', () => {
    const { write, commit, git, repo, base } = workspaceFixture();
    git('switch', '--quiet', '--detach', base);
    write('apps/runtime/src/loader.ts', 'export const load = (name: string) => import(name);\n');
    const start = commit('runtime: load plugins by name');
    write('apps/cli/src/label.ts', 'export const label = "all orders";\n');
    const head = commit('cli: widen the label');
    git('switch', '--quiet', '--detach', start);
    write(freezeTest, "import { load } from '../../src/loader.ts';\nexport const frozen = load;\n");
    const advanced = commit('redesign: load plugins');
    git('switch', '--quiet', '--detach', head);
    git('merge', '--quiet', '--no-ff', '-m', 'merge main', advanced);
    expect(
      compareReviewPlans(['carry', repo, start, head, advanced, git('rev-parse', 'HEAD')]),
    ).toEqual({
      eligible: false,
      reason:
        'The net target change is coupled to the reviewed change: the imports of apps/runtime/src/loader.ts could not be classified in the prospective tree',
    });
  });

  it('requires a clean refresh of the reviewed head whenever main changed', () => {
    const { repo, git, write, commit, base, head } = workspaceFixture();
    git('switch', '--quiet', '--detach', base);
    write(freezeTest, 'export const frozen = 1;\n');
    const advanced = commit('main advances');
    expect(compareReviewPlans(['carry', repo, base, head, advanced, head])).toEqual({
      eligible: false,
      reason: `The proposed head is not a clean refresh: Head ${head} does not extend the last reviewed head ${head}`,
    });
    git('switch', '--quiet', '--detach', head);
    git('merge', '--quiet', '--no-ff', '-m', 'merge main', advanced);
    expect(
      compareReviewPlans(['carry', repo, base, head, advanced, git('rev-parse', 'HEAD')]),
    ).toMatchObject({ eligible: true });
    git('switch', '--quiet', '--detach', advanced);
    git('revert', '--no-edit', advanced);
    expect(
      compareReviewPlans(['carry', repo, base, head, git('rev-parse', 'HEAD'), head]),
    ).toMatchObject({ eligible: true });
  });

  it.each([
    [
      'a path reference',
      'apps/runtime/tests/redesign/labels.d.ts',
      '/// <reference path="../../../cli/src/label.ts" />\nexport type Label = string;\n',
    ],
    [
      'a types reference',
      'apps/runtime/tests/redesign/labels.d.ts',
      '/// <reference types="kv" />\nexport type Label = string;\n',
    ],
    [
      'global script declarations',
      'apps/runtime/tests/redesign/labels.d.ts',
      'declare const label: string;\n',
    ],
    [
      'an ambient module declaration',
      'apps/runtime/tests/redesign/labels.ts',
      "declare module 'kv' {\n  export const label: string;\n}\nexport const labels = 1;\n",
    ],
    [
      'a global namespace export',
      'apps/runtime/tests/redesign/labels.d.ts',
      'export declare const label: string;\nexport as namespace Labels;\n',
    ],
    [
      'a documentation type import',
      'apps/runtime/tests/redesign/labels.js',
      "/** @type {import('./missing.ts').Label} */\nexport const label = 'all orders';\n",
    ],
    [
      'a documentation import tag',
      'apps/runtime/tests/redesign/labels.js',
      "/** @import { Label } from './missing.ts' */\n/** @type {Label} */\nexport const label = 'all orders';\n",
    ],
  ])(
    'requires fresh review when main adds %s that the resolver does not follow',
    (_, path, source) => {
      const { write, land, carry } = workspaceFixture();
      const refresh = land(() => {
        write(freezeTest, 'export const frozen = 1;\n');
        write(path, source);
      });
      expect(carry(refresh)).toEqual({
        eligible: false,
        reason: `The net target change is coupled to the reviewed change: the imports of ${path} could not be classified in the prospective tree`,
      });
    },
  );

  it.each([
    [
      'augments another module',
      'apps/runtime/src/augment.ts',
      'declare global {\n  var label: string;\n}\nexport const augmented = 1;\n',
    ],
    [
      'exports a global namespace',
      'apps/runtime/src/augment.d.ts',
      'export declare const augmented: number;\nexport as namespace Augmented;\n',
    ],
    [
      'imports a type in its documentation',
      'apps/runtime/src/augment.js',
      "/** @type {import('./missing.ts').Count} */\nexport const augmented = 1;\n",
    ],
  ])('requires fresh review when a file that main reaches %s', (_, path, source) => {
    const { write, commit, git, repo, base } = workspaceFixture();
    git('switch', '--quiet', '--detach', base);
    write(path, source);
    const start = commit('runtime: add the shared declaration');
    write('apps/cli/src/label.ts', 'export const label = "all orders";\n');
    const head = commit('cli: widen the label');
    git('switch', '--quiet', '--detach', start);
    write(
      freezeTest,
      `import { augmented } from '../../src/${basename(path).replace(/\.d\.ts$/, '.js')}';\nexport const frozen = augmented;\n`,
    );
    const advanced = commit('redesign: read the shared declaration');
    git('switch', '--quiet', '--detach', head);
    git('merge', '--quiet', '--no-ff', '-m', 'merge main', advanced);
    expect(
      compareReviewPlans(['carry', repo, start, head, advanced, git('rev-parse', 'HEAD')]),
    ).toEqual({
      eligible: false,
      reason: `The net target change is coupled to the reviewed change: the imports of ${path} could not be classified in the prospective tree`,
    });
  });

  it('carries the review across ordinary documentation in a file that main changes', () => {
    const { write, land, carry } = workspaceFixture();
    const refresh = land(() => {
      write(
        freezeTest,
        "import { label } from './labels.js';\nexport const frozen = label('x');\n",
      );
      write(
        'apps/runtime/tests/redesign/labels.js',
        '/**\n * Returns the label shown for a frozen order. See {@link label}.\n * @param {string} name the label to show\n * @returns {string} the same label\n */\nexport function label(name) {\n  return name;\n}\n',
      );
    });
    expect(carry(refresh)).toEqual({
      eligible: true,
      reason: 'The reviewed change and obligations are covered',
    });
  });

  it('requires fresh review when main adds a symbolic link where source is expected', () => {
    const { repo, write, land, carry } = workspaceFixture();
    const link = 'apps/runtime/tests/redesign/label.ts';
    const refresh = land(() => {
      write(freezeTest, 'export const frozen = 1;\n');
      symlinkSync('../../../cli/src/label.ts', join(repo, link));
    });
    expect(carry(refresh)).toEqual({
      eligible: false,
      reason: `The net target change is coupled to the reviewed change: ${link} is not a regular file in Git in the prospective tree`,
    });
  });

  it('requires fresh review when main reaches a symbolic link through an import', () => {
    const { write, commit, git, repo, base } = workspaceFixture();
    git('switch', '--quiet', '--detach', base);
    symlinkSync('clock.ts', join(repo, 'apps/runtime/src/shim.ts'));
    const start = commit('runtime: alias the clock');
    write('apps/cli/src/label.ts', 'export const label = "all orders";\n');
    const head = commit('cli: widen the label');
    git('switch', '--quiet', '--detach', start);
    write(freezeTest, "import '../../src/shim.ts';\nexport const frozen = 1;\n");
    const advanced = commit('redesign: use the clock alias');
    git('switch', '--quiet', '--detach', head);
    git('merge', '--quiet', '--no-ff', '-m', 'merge main', advanced);
    expect(
      compareReviewPlans(['carry', repo, start, head, advanced, git('rev-parse', 'HEAD')]),
    ).toEqual({
      eligible: false,
      reason:
        'The net target change is coupled to the reviewed change: apps/runtime/src/shim.ts is not a regular file in Git in the prospective tree',
    });
  });

  it('requires fresh review when main changes source that does not parse', () => {
    const { write, land, carry } = workspaceFixture();
    const refresh = land(() =>
      write(freezeTest, "import { now } from '../../src/clock.ts';\nexport const = now(;\n"),
    );
    expect(carry(refresh)).toEqual({
      eligible: false,
      reason: `The net target change is coupled to the reviewed change: ${freezeTest} does not parse in the prospective tree`,
    });
  });

  it('requires fresh review when main changes a file whose imports the resolver does not read', () => {
    const { write, land, carry } = workspaceFixture();
    const page = 'apps/runtime/tests/redesign/page.astro';
    const refresh = land(() => {
      write(freezeTest, 'export const frozen = 1;\n');
      write(page, "---\nimport { label } from '../../../cli/src/label.ts';\n---\n");
    });
    expect(carry(refresh)).toEqual({
      eligible: false,
      reason: `The net target change is coupled to the reviewed change: ${page} can import code that the resolver does not read in the prospective tree`,
    });
  });

  it('requires fresh review when main changes a path that no module owns', () => {
    const { write, land, carry } = workspaceFixture();
    const refresh = land(() => {
      write(freezeTest, 'export const frozen = 1;\n');
      write('apps/runtime/unowned.ts', 'export const unowned = 1;\n');
    });
    expect(carry(refresh)).toEqual({
      eligible: false,
      reason: 'The net target change could not be classified in both contexts',
    });
  });

  it('requires fresh review when the refreshed head changes the reviewed patch', () => {
    const { write, commit, land, carry } = workspaceFixture();
    const { advanced } = land(() => write(freezeTest, 'export const frozen = 1;\n'));
    write('apps/cli/src/label.ts', 'export const label = "all orders";\n');
    expect(carry({ advanced, refreshed: commit('cli: widen the label') })).toEqual({
      eligible: false,
      reason: matching.stringMatching(
        /^The proposed head is not a clean refresh: Commit [0-9a-f]{40} is not a merge of main$/,
      ),
    });
  });

  it('requires fresh review when the refreshed change gains an obligation', () => {
    const { repo, write, base, head, land } = workspaceFixture();
    const { advanced, refreshed } = land(() => write(freezeTest, 'export const frozen = 1;\n'));
    const result = compareReviewPlans(['carry', repo, base, head, advanced, refreshed], {
      plan: (request) => {
        const plan = planChange(request);
        return request.base === advanced && !request.targetContext
          ? { ...plan, reviewerCount: 2 }
          : plan;
      },
    });
    expect(result).toEqual({
      eligible: false,
      reason: 'The change requires additional verification or review',
    });
  });
});
