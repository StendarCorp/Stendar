import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { compareReviewPlans } from './compare-review-plans.ts';
import { planChange } from './review-plan.ts';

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
      { encoding: 'utf8' },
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
    'scripts/ci/modules.json',
    JSON.stringify({
      modules: [
        { id: 'docs', roots: ['docs'] },
        { id: 'control-actions', roots: ['src/orders'], moneyPath: true },
        { id: 'root', roots: ['AGENTS.md', 'package.json', 'pnpm-workspace.yaml', 'scripts/ci'] },
      ],
    }),
  );
  git('init', '-q');
  const unplanned = commit('base');
  write('scripts/ci/review-plan.ts', '// previously deployed planner\n');
  const ancestor = commit('install planner');
  const guide = 'docs/src/content/docs/guides/demo.md';
  write(guide, 'guide\n');
  const head = commit('docs: add guide');
  git('switch', '--quiet', '--detach', ancestor);
  write('docs/src/content/docs/index.md', 'independent edit\n');
  const base = commit('docs: add index');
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
    subject: [repo, base, head, record, pr],
  };
}

describe('protected plan comparison', { timeout: 30_000 }, () => {
  it('matches both artifacts to their exact revisions when the queue and PR have different merge bases', () => {
    const { subject, candidate, queue, reviewed, queued, ancestor, base } = fixture();
    expect(reviewed.mergeBase).toBe(ancestor);
    expect(queued.mergeBase).toBe(base);
    compareReviewPlans(['pr', ...subject]);
    const result = spawnSync(
      process.execPath,
      [resolve('scripts/ci/compare-review-plans.ts'), 'queue', ...subject, candidate, queue],
      { encoding: 'utf8' },
    );
    expect(result.status, result.stderr).toBe(0);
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
      { ...reviewed, version: 2 },
      { ...reviewed, head: base },
      { ...reviewed, wardenCount: 1 },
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

  it('rejects an authentic candidate plan when its obligations exceed the reviewed ones', () => {
    const { write, commit, artifact, repo, base, reviewed, subject, queue } = fixture();
    write('AGENTS.md', 'Add an admission policy.\n');
    const expanded = commit('change queue scope');
    const largerPlan = planChange({ repo, base, head: expanded });
    expect(largerPlan.wardenCount).toBeGreaterThan(reviewed.wardenCount);
    artifact('queue.json', largerPlan);
    expect(() => compareReviewPlans(['queue', ...subject, expanded, queue])).toThrow(
      'additional verification or review',
    );
  });
});
