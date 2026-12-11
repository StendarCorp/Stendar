import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { repositoryImports } from './money-path.ts';
import { planChange, type ReviewPlan } from './review-plan.ts';

type Pair = Pick<ReviewPlan, 'base' | 'head'>;

function git(repo: string, ...args: string[]) {
  return execFileSync('git', ['--no-replace-objects', '-C', repo, ...args], {
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function pins(base: string, head: string): Pair {
  if (![base, head].every((sha) => /^[a-f0-9]{40}$/.test(sha)))
    throw new Error('Expected full protected base and head SHAs');
  return { base, head };
}

function planner(repo: string, base: string) {
  const entry = git(repo, 'ls-tree', base, '--', 'scripts/ci/review-plan.ts').toString();
  if (!/^100(?:644|755) blob [a-f0-9]{40}\tscripts\/ci\/review-plan\.ts\n$/.test(entry))
    throw new Error('The base has no protected change planner');
}

function netDiff(repo: string, from: string, to: string, format: '--raw' | '--name-only') {
  return git(
    repo,
    'diff-tree',
    '-r',
    '--no-commit-id',
    '--no-renames',
    '--no-abbrev',
    '--ignore-submodules=none',
    '-z',
    format,
    from,
    to,
    '--',
  );
}

function containedIn(repo: string, older: string, newer: string) {
  return git(repo, 'rev-list', '--max-count=1', older, '--not', newer, '--').length === 0;
}

function withinPlan(current: ReviewPlan, reviewed: ReviewPlan) {
  return (
    current.wardenCount <= reviewed.wardenCount &&
    current.verificationDepth <= reviewed.verificationDepth &&
    current.checks.every((check) => reviewed.checks.includes(check)) &&
    current.models.every((model) => reviewed.models.includes(model))
  );
}

class ReviewRequired extends Error {}
class CandidateMismatch extends Error {}

function changedPlannerInput(paths: ReadonlySet<string>) {
  const importsOf = repositoryImports(fileURLToPath(new URL('../../', import.meta.url)));
  const inputs = new Set(['scripts/ci/review-plan.ts']);
  for (const file of inputs) {
    if (paths.has(file)) return true;
    for (const dependency of importsOf(file, true)) inputs.add(dependency);
  }
  return false;
}

function checkComparison(
  repo: string,
  prior: Pair,
  current: Pair,
  candidate: boolean,
  plan: (pair: Pair) => ReviewPlan,
) {
  planner(repo, current.base);
  if (!containedIn(repo, prior.base, current.base))
    throw new ReviewRequired('The protected base did not advance from the reviewed base');
  if (prior.base !== current.base) planner(repo, prior.base);
  if (
    !candidate &&
    prior.head !== current.head &&
    (prior.base === current.base || !containedIn(repo, prior.head, current.head))
  )
    throw new ReviewRequired('The proposed head changed outside a target refresh');

  const landed = new Set(
    netDiff(repo, prior.base, current.base, '--name-only')
      .toString('utf8')
      .split('\0')
      .filter(Boolean),
  );
  if (landed.size && changedPlannerInput(landed))
    throw new ReviewRequired('The protected change planner or an imported policy input changed');
  const reviewed = plan(prior);
  const mergeBase = git(repo, 'merge-base', '--all', current.base, current.head).toString().trim();
  if (!/^[a-f0-9]{40}$/.test(mergeBase)) throw new Error('A unique merge base is required');
  if (
    candidate &&
    git(repo, 'show', '-s', '--format=%P', current.head).toString().trim() !== current.base
  )
    throw new CandidateMismatch(
      'The queue candidate must have the current queue base as its only parent',
    );

  if (landed.size) {
    const paths = netDiff(repo, reviewed.mergeBase, prior.head, '--name-only')
      .toString('utf8')
      .split('\0');
    if (paths.some((path) => landed.has(path)))
      throw new ReviewRequired('The net target change overlaps the reviewed paths');
    if (plan({ base: prior.base, head: current.base }).wardenCount !== 0)
      throw new ReviewRequired('The net target change requires Warden review');
  }
  const delta = netDiff(repo, mergeBase, current.head, '--raw');
  if (!delta.length || !delta.equals(netDiff(repo, reviewed.mergeBase, prior.head, '--raw'))) {
    const reason = 'The reviewed paths, modes or contents changed';
    if (candidate) throw new CandidateMismatch(reason);
    throw new ReviewRequired(reason);
  }
  if (!withinPlan(plan(current), reviewed))
    throw new ReviewRequired('The change requires additional verification or review');
}

function matchArtifact(path: string, expected: ReviewPlan, source: string) {
  const actual: unknown = JSON.parse(readFileSync(path, 'utf8'));
  if (!isDeepStrictEqual(actual, expected)) {
    throw new Error(
      `${source} plan differs from the protected replay for ${expected.base}..${expected.head}`,
    );
  }
}

export function compareReviewPlans(args: readonly string[]) {
  const [mode, repo, base, head, reviewedFile, prFile, ...rest] = args;
  const usage =
    'Usage: compare-review-plans.ts carry|candidate <repo> <oldBase> <oldHead> <newBase> <newHead>, or pr|queue <repo> <prBase> <prHead> <reviewed.json> <pr.json> [<candidate> <queue.json>] [--reviewed <oldBase> <oldHead>] [--queue-base <queueBase>]';
  if (!repo || !base || !head || !reviewedFile) throw new Error(usage);
  const pr = pins(base, head);
  const plans = new Map<string, ReviewPlan>();
  const plan = (pair: Pair) => {
    const key = `${pair.base}..${pair.head}`;
    const existing = plans.get(key);
    if (existing) return existing;
    const value = planChange({ repo, ...pair });
    plans.set(key, value);
    return value;
  };
  if (mode === 'carry' || mode === 'candidate') {
    if (rest.length || (!prFile && mode === 'carry')) throw new Error(usage);
    const next = prFile ? pins(reviewedFile, prFile) : pins(base, reviewedFile);
    try {
      checkComparison(repo, pr, next, mode === 'candidate', plan);
      return { eligible: true, reason: 'The reviewed change and obligations are covered' };
    } catch (error) {
      if (error instanceof ReviewRequired || error instanceof CandidateMismatch)
        return { eligible: false, reason: error.message };
      throw error;
    }
  }
  if (!prFile || (mode !== 'pr' && mode !== 'queue')) throw new Error(usage);
  const candidate = mode === 'queue' ? rest.shift() : undefined;
  const queueFile = mode === 'queue' ? rest.shift() : undefined;
  if (mode === 'queue' && (!candidate || !queueFile)) throw new Error(usage);
  let reviewed = pr;
  if (rest[0] === '--reviewed') {
    const [, oldBase, oldHead] = rest.splice(0, 3);
    if (!oldBase || !oldHead) throw new Error(usage);
    reviewed = pins(oldBase, oldHead);
  }
  let queueBase = base;
  if (mode === 'queue' && rest[0] === '--queue-base') {
    const [, supplied] = rest.splice(0, 2);
    if (!supplied) throw new Error(usage);
    queueBase = supplied;
  }
  if (rest.length) throw new Error(usage);
  checkComparison(repo, reviewed, pr, false, plan);
  matchArtifact(reviewedFile, plan(reviewed), 'Reviewed');
  matchArtifact(prFile, plan(pr), 'Pull request CI');
  if (candidate && queueFile) {
    const queue = pins(queueBase, candidate);
    if (!containedIn(repo, pr.base, queue.base))
      throw new Error('The candidate base is behind the pull request CI base');
    checkComparison(repo, reviewed, queue, true, plan);
    if (!withinPlan(plan(queue), plan(pr)))
      throw new ReviewRequired('The queue candidate requires additional verification or review');
    matchArtifact(queueFile, plan(queue), 'Merge queue CI');
  }
  return { status: 'plans-match' };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    console.log(JSON.stringify(compareReviewPlans(process.argv.slice(2))));
  } catch (error) {
    console.log(
      JSON.stringify({
        status: error instanceof ReviewRequired ? 'review-required' : 'verification-required',
        reason: error instanceof Error ? error.message : String(error),
      }),
    );
    process.exitCode = 1;
  }
}
