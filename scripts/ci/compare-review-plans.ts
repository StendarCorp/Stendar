import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { contains, readModules } from './modules.ts';
import { repositoryImports } from './money-path.ts';
import { requireReviewFixProof } from './prove-fix.ts';
import { manifestDependencySections } from '../security/ioc-rules.ts';
import { deriveWorkspacePackages, isRecord } from './repository-facts.ts';
import { reviewDiff, reviewGit as git } from './review-git.ts';
import { planChange, type ReviewPlan } from './review-plan.ts';
import { createTypeScriptImportResolver } from './typescript-import-resolver.ts';

type Pair = Pick<ReviewPlan, 'base' | 'head'>;
type TargetContext = { readonly reviewed: Pair; readonly prospective: Pair };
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

const repositoryWideInputs = [
  ['GitHub', ['.github/**']],
  ['dependency', ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', '.nvmrc', 'patches/**']],
  [
    'toolchain',
    [
      'turbo.json',
      'tsconfig.json',
      'tooling/typescript-config/**',
      '.oxlintrc.json',
      '.oxfmtrc.json',
      'scripts/lint/**',
      'scripts/security/**',
      'formal/**',
    ],
  ],
  ['shared test', ['tests/*.ts', 'tooling/verify-stendar/**']],
  [
    'policy',
    ['**/AGENTS.md', '**/CLAUDE.md', 'SECURITY.md', 'CONTRIBUTING.md', '.agents/**', '.claude/**'],
  ],
] as const;

function repositoryWideInput(paths: Iterable<string>) {
  for (const path of paths) {
    const input = repositoryWideInputs.find(([, patterns]) =>
      patterns.some((pattern) => posix.matchesGlob(path, pattern)),
    )?.[0];
    if (input) return `${input} input ${path}`;
  }
  return undefined;
}

const scratchGit = (cwd: string, ...args: string[]) =>
  git(
    cwd,
    '-c',
    'core.hooksPath=/dev/null',
    '-c',
    'core.symlinks=false',
    '-c',
    'submodule.recurse=false',
    ...args,
  ).toString('utf8');

const importScanned = (file: string) =>
  /\.(?:[cm]?ts|tsx|[cm]?js)$/.test(file) && !/\.d\.[cm]?ts$/.test(file);
const packageSpecifier = /^((?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*)(?:\/[^/].*)?$/i;
const localDependency = /^(?:file|link|portal|workspace):|^\.{0,2}\//;
const aliasTarget = /^npm:((?:@[^/@]+\/)?[^/@]+)/;

function workspaceTree(checkout: string) {
  const packages = ['.', ...deriveWorkspacePackages(checkout).map(({ path }) => path)].map(
    (path) => {
      const manifest: unknown = JSON.parse(
        readFileSync(join(checkout, path, 'package.json'), 'utf8'),
      );
      return { path, manifest: isRecord(manifest) ? manifest : {} };
    },
  );
  const [root] = packages;
  const owning = (path: string) =>
    packages
      .filter(({ path: directory }) => directory === '.' || contains(directory, path))
      .reduce((longest, entry) => (entry.path.length > longest.path.length ? entry : longest));
  const declared = ({ manifest }: (typeof packages)[number], name: string) =>
    manifestDependencySections.flatMap((section) => {
      const dependencies = manifest[section];
      return isRecord(dependencies) && Object.hasOwn(dependencies, name)
        ? [dependencies[name]]
        : [];
    });
  const workspaceNames = new Set(
    packages.flatMap(({ manifest: { name } }) => (typeof name === 'string' ? [name] : [])),
  );
  const registryPackage = (file: string, specifier: string) => {
    const name = packageSpecifier.exec(specifier)?.[1];
    if (!name || workspaceNames.has(name)) return false;
    const specifications = [...declared(owning(file), name), ...declared(root!, name)];
    return (
      specifications.length > 0 &&
      specifications.every(
        (specification) =>
          typeof specification === 'string' &&
          !localDependency.test(specification) &&
          !workspaceNames.has(aliasTarget.exec(specification)?.[1] ?? name),
      )
    );
  };
  return { owning, registryPackage };
}

function owners(
  modules: ReturnType<typeof readModules>,
  workspace: ReturnType<typeof workspaceTree>,
  paths: readonly string[],
) {
  const owned = new Map<string, string>();
  for (const path of paths) {
    const containing = modules.filter((module) =>
      module.roots.some((root) => contains(root, path)),
    );
    if (!containing.length) return { unmapped: path };
    for (const { id } of containing) owned.set(`module ${id}`, path);
    owned.set(`workspace package ${workspace.owning(path).path}`, path);
  }
  return { owned };
}

function couplingInTree(
  checkout: string,
  landed: readonly string[],
  reviewedPaths: readonly string[],
) {
  const modules = readModules(checkout);
  const workspace = workspaceTree(checkout);
  const [target, reviewed] = [landed, reviewedPaths].map((paths) =>
    owners(modules, workspace, paths),
  ) as [ReturnType<typeof owners>, ReturnType<typeof owners>];
  if (!target.owned) return `${target.unmapped} has no module owner`;
  if (!reviewed.owned) return `${reviewed.unmapped} has no module owner`;
  for (const [owner, path] of target.owned) {
    const other = reviewed.owned.get(owner);
    if (other) return `${path} and ${other} share the ${owner}`;
  }

  const files = new Set(scratchGit(checkout, 'ls-files', '-z').split('\0').filter(Boolean));
  const importsOf = repositoryImports(checkout, {
    dependencyRoot: fileURLToPath(new URL('../../', import.meta.url)),
    createResolver: (options) => {
      const resolver = createTypeScriptImportResolver(options);
      return {
        resolve: (file) =>
          resolver
            .resolve(file)
            .map((edge) =>
              edge.kind === 'unresolved' && workspace.registryPackage(file, edge.specifier)
                ? { ...edge, kind: 'external', packageName: undefined, reExportChain: [] }
                : edge,
            ),
      };
    },
  });
  const reach = (from: readonly string[], to: ReadonlySet<string>) => {
    const pending = from.filter((file) => files.has(file)).map((file) => [file, file] as const);
    const visited = new Set<string>();
    while (pending.length) {
      const [file, root] = pending.pop()!;
      if (visited.has(file) || !importScanned(file)) continue;
      visited.add(file);
      const imports = importsOf(file);
      if (imports.uncertain) return `the imports of ${file} could not be classified`;
      for (const dependency of imports.files) {
        if (to.has(dependency)) return `${root} imports ${dependency}`;
        if (files.has(dependency)) pending.push([dependency, root]);
      }
    }
    return undefined;
  };
  return reach(reviewedPaths, new Set(landed)) ?? reach(landed, new Set(reviewedPaths));
}

function refreshCoupling(
  repo: string,
  context: TargetContext,
  landed: readonly string[],
  reviewedPaths: readonly string[],
): string | undefined {
  const scratch = mkdtempSync(join(tmpdir(), 'stendar-review-refresh-'));
  try {
    const checkout = join(scratch, 'source');
    scratchGit(
      scratch,
      'clone',
      '--quiet',
      '--local',
      '--shared',
      '--no-checkout',
      '--template=',
      '--',
      resolve(repo),
      checkout,
    );
    for (const [side, { base, head }] of Object.entries(context)) {
      const tree = scratchGit(checkout, 'merge-tree', '--write-tree', '--no-messages', base, head);
      scratchGit(checkout, 'read-tree', '--reset', '-u', tree.trim());
      const coupling = couplingInTree(checkout, landed, reviewedPaths);
      if (coupling) return `${coupling} in the ${side} tree`;
    }
    return undefined;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function checkComparison(
  repo: string,
  prior: Pair,
  current: Pair,
  candidate: boolean,
  plan: (comparison: Omit<PlanRequest, 'repo'>) => ReviewPlan,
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

  const interval = { base: prior.base, head: current.base };
  const landed = new Set(
    reviewDiff(repo, interval, '--name-only').toString('utf8').split('\0').filter(Boolean),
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

  const reviewedDelta = { base: reviewed.mergeBase, head: prior.head };
  if (landed.size) {
    const paths = reviewDiff(repo, reviewedDelta, '--name-only')
      .toString('utf8')
      .split('\0')
      .filter(Boolean);
    if (paths.some((path) => landed.has(path)))
      throw new ReviewRequired('The net target change overlaps the reviewed paths');
    const input = repositoryWideInput(landed);
    if (input)
      throw new ReviewRequired(`The net target change updates the repository-wide ${input}`);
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
    if (classification.requiresFreshReview) {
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
        throw new ReviewRequired(`The net target change requires fresh review because ${coupling}`);
    }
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

function matchArtifact(path: string, expected: ReviewPlan, source: string) {
  const actual: unknown = JSON.parse(readFileSync(path, 'utf8'));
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
    'Usage: compare-review-plans.ts carry|candidate <repo> <oldBase> <oldHead> <newBase> <newHead>, or pr|queue <repo> <prBase> <prHead> <reviewed.json> <pr.json> [<candidate> <queue.json>] [--reviewed <oldBase> <oldHead>] [--queue-base <queueBase>]';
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
