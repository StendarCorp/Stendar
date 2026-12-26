import { readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import {
  mainMergeProblem,
  markedOwner,
  refreshCoupling,
  repositoryWideInput,
} from './main-refresh.ts';
import { repositoryImports } from './money-path.ts';
import { modulesPath, parseModules } from './modules.ts';
import { requireReviewFixProof } from './prove-fix.ts';
import { reviewDiff, reviewGit as git, reviewGitText } from './review-git.ts';
import { planChange, type ReviewPlan } from './review-plan.ts';
import { fieldOf } from './unknown-fields.ts';

type Pair = Pick<ReviewPlan, 'base' | 'head'>;
type PlanRequest = Parameters<typeof planChange>[0];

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

function containedIn(repo: string, older: string, newer: string) {
  return git(repo, 'rev-list', '--max-count=1', older, '--not', newer, '--').length === 0;
}

function withinPlan(current: ReviewPlan, reviewed: ReviewPlan) {
  return (
    current.reviewerCount <= reviewed.reviewerCount &&
    current.verificationDepth <= reviewed.verificationDepth &&
    current.checks.every((check) => reviewed.checks.includes(check)) &&
    current.models.every((model) => reviewed.models.includes(model))
  );
}

class ReviewRequired extends Error {}
class CandidateMismatch extends Error {}

function changedPlannerInput(paths: ReadonlySet<string>) {
  if (paths.has('scripts/security/policy-root.json')) return true;
  const importsOf = repositoryImports(fileURLToPath(new URL('../../', import.meta.url)));
  const inputs = new Set(['scripts/ci/review-plan.ts']);
  for (const file of inputs) {
    if (paths.has(file)) return true;
    const imports = importsOf(file, true);
    if (imports.uncertain)
      throw new ReviewRequired('The protected change planner dependencies could not be classified');
    for (const dependency of imports.files) inputs.add(dependency);
  }
  return false;
}

function moneyFile(repo: string, revisions: readonly string[], paths: readonly string[]) {
  const modules = revisions.flatMap((revision) =>
    parseModules(reviewGitText(repo, 'show', `${revision}:${modulesPath}`)),
  );
  return paths.find((path) => markedOwner(modules, ['moneyPath'], path));
}

function checkComparison(
  repo: string,
  prior: Pair,
  current: Pair,
  comparison: 'refresh' | 'candidate' | 'group',
  plan: (comparison: Omit<PlanRequest, 'repo'>) => ReviewPlan,
) {
  const candidate = comparison !== 'refresh';
  const reviewedTogether = comparison === 'group';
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

  const interval = { base: prior.base, head: current.base };
  const landed = new Set(
    reviewDiff(repo, interval, '--name-only').toString('utf8').split('\0').filter(Boolean),
  );
  if (landed.size && !reviewedTogether && changedPlannerInput(landed))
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

  const reviewedDelta = { base: reviewed.mergeBase, head: prior.head };
  const paths =
    landed.size || reviewedTogether
      ? reviewDiff(repo, reviewedDelta, '--name-only').toString('utf8').split('\0').filter(Boolean)
      : [];
  if (paths.some((path) => landed.has(path)))
    throw new ReviewRequired('The net target change overlaps the reviewed paths');
  if (reviewedTogether) {
    const money = moneyFile(repo, [prior.base, current.head], [...landed, ...paths]);
    if (money)
      throw new ReviewRequired(`${money} touches money, so the change that holds it lands alone`);
    if (plan({ base: prior.base, head: current.head }).reviewerCount === 2)
      throw new ReviewRequired('A change in this group needs two reviewers, so it lands alone');
  }
  const input = !reviewedTogether && repositoryWideInput(landed);
  if (input) throw new ReviewRequired(`The net target change updates the repository-wide ${input}`);
  if (!candidate && (prior.head !== current.head || landed.size)) {
    const problem = mainMergeProblem(repo, current.base, current.head, prior.head);
    if (problem) throw new ReviewRequired(`The proposed head is not a clean refresh: ${problem}`);
  }
  if (landed.size && !reviewedTogether) {
    const targetContext = { reviewed: prior, prospective: current };
    const unavailable = 'The net target change could not be classified in both contexts';
    let classification: ReviewPlan;
    try {
      classification = plan({ ...interval, targetContext });
    } catch (error) {
      throw new ReviewRequired(unavailable, { cause: error });
    }
    if (
      classification.base !== interval.base ||
      classification.mergeBase !== interval.base ||
      classification.head !== interval.head ||
      !isDeepStrictEqual(classification.targetContext, targetContext) ||
      typeof classification.requiresFreshReview !== 'boolean'
    )
      throw new ReviewRequired(unavailable);
    let coupling: string | undefined;
    try {
      coupling = refreshCoupling(repo, targetContext, [...landed], paths);
    } catch (error) {
      throw new ReviewRequired(
        'The net target change could not be checked against the reviewed paths',
        { cause: error },
      );
    }
    if (coupling)
      throw new ReviewRequired(
        `The net target change is coupled to the reviewed change: ${coupling}`,
      );
  }
  const delta = reviewDiff(repo, { base: mergeBase, head: current.head }, '--raw');
  if (!delta.length || !delta.equals(reviewDiff(repo, reviewedDelta, '--raw'))) {
    const reason = 'The reviewed paths, modes or contents changed';
    if (candidate) throw new CandidateMismatch(reason);
    throw new ReviewRequired(reason);
  }
  if (!withinPlan(plan(current), reviewed))
    throw new ReviewRequired('The change requires additional verification or review');
}

function requireOne(ways: readonly (() => void)[], none: string) {
  const refusals: string[] = [];
  for (const way of ways) {
    try {
      way();
      return;
    } catch (error) {
      if (!(error instanceof ReviewRequired)) throw error;
      refusals.push(error.message);
    }
  }
  throw new ReviewRequired(refusals.join('. ') || none);
}

const readPlan = (path: string): unknown => JSON.parse(readFileSync(path, 'utf8'));

function matchArtifact(path: string, expected: ReviewPlan, source: string) {
  const actual = readPlan(path);
  if (!isDeepStrictEqual(actual, expected)) {
    throw new Error(
      `${source} plan differs from the protected replay for ${expected.base}..${expected.head}`,
    );
  }
}

export function compareReviewPlans(
  args: readonly string[],
  {
    plan: buildPlan = planChange,
  }: { readonly plan?: (request: PlanRequest) => ReviewPlan | undefined } = {},
) {
  const [mode, repo, base, head, reviewedFile, prFile, ...rest] = args;
  const usage =
    'Usage: compare-review-plans.ts carry|candidate <repo> <oldBase> <oldHead> <newBase> <newHead>, or pr|queue <repo> <prBase> <prHead> <reviewed.json> <pr.json> [<candidate> <queue.json>] [--reviewed <oldBase> <oldHead>] [--queue-base <queueBase>] [--main <liveMain>] [--group-tree <reviewedTree>]';
  if (!repo || !base || !head || !reviewedFile) throw new Error(usage);
  const pr = pins(base, head);
  const plans = new Map<string, ReviewPlan>();
  const plan = (comparison: Omit<PlanRequest, 'repo'>) => {
    const key = JSON.stringify(comparison);
    const existing = plans.get(key);
    if (existing) return existing;
    const value = buildPlan({ repo, ...comparison });
    if (!value) throw new Error('The protected planner did not produce a plan');
    plans.set(key, value);
    return value;
  };
  if (mode === 'carry' || mode === 'candidate') {
    if (rest.length || (!prFile && mode === 'carry')) throw new Error(usage);
    const next = prFile ? pins(reviewedFile, prFile) : pins(base, reviewedFile);
    try {
      checkComparison(repo, pr, next, mode === 'candidate' ? 'candidate' : 'refresh', plan);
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
  const option = (name: string) => {
    if (mode !== 'queue' || rest[0] !== name) return undefined;
    const [, supplied] = rest.splice(0, 2);
    if (!supplied) throw new Error(usage);
    return supplied;
  };
  const queueBase = option('--queue-base') ?? base;
  const liveMain = option('--main');
  const groupTree = option('--group-tree');
  if (rest.length || (groupTree && !liveMain)) throw new Error(usage);
  checkComparison(repo, reviewed, pr, 'refresh', plan);
  matchArtifact(reviewedFile, plan(reviewed), 'Reviewed');
  matchArtifact(prFile, plan(pr), 'Pull request CI');
  if (candidate && queueFile) {
    const queue = pins(queueBase, candidate);
    const planned = pins(String(fieldOf(readPlan(queueFile), 'base')), candidate);
    const history = [pr.base, planned.base, liveMain ?? queue.base, queue.base];
    if (history.some((newer, index) => !containedIn(repo, history[index - 1] ?? newer, newer)))
      throw new Error(
        `Merge queue CI planned the candidate from ${planned.base}, which is not a main commit between the reviewed base and the queue base`,
      );
    matchArtifact(queueFile, plan(planned), 'Merge queue CI');
    const alone = planned.base === queue.base;
    const together = reviewGitText(repo, 'rev-parse', `${queue.base}^{tree}`).trim() === groupTree;
    requireOne(
      [
        ...(alone ? [() => checkComparison(repo, reviewed, queue, 'candidate', plan)] : []),
        ...(together ? [() => checkComparison(repo, pr, queue, 'group', plan)] : []),
      ],
      `The change was not reviewed on top of the changes ahead of it at ${queue.base}`,
    );
    if (!withinPlan(plan(queue), plan(pr)))
      throw new ReviewRequired('The queue candidate requires additional verification or review');
  }
  if (plan(pr).checks.includes('fix-proof'))
    return {
      status: 'plans-match',
      requiredPrProof: { base, head, mergeBase: plan(pr).mergeBase },
    };
  return { status: 'plans-match' };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const args = process.argv.slice(2);
    const result = compareReviewPlans(args);
    if (result.requiredPrProof) {
      const { base, head, mergeBase } = result.requiredPrProof;
      const json = process.env.STENDAR_REVIEW_FIX_PROOF;
      const cwd = args[1];
      if (!cwd || !json)
        throw new Error(
          'Provide the current PR fix proof from verify:change in STENDAR_REVIEW_FIX_PROOF',
        );
      const fixProof = requireReviewFixProof(
        { cwd, base, head, comparison: `${mergeBase}..${head}` },
        json,
      );
      console.log(JSON.stringify({ ...result, fixProof }));
    } else console.log(JSON.stringify(result));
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
