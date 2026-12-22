import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { MONEY_SPECIFICATION, relevantSpecifications } from '../../formal/check.ts';
import { selectChangeIntegration } from './exchange-integration.ts';
import { isPolicyRootPath } from '../security/policy-root.ts';
import { runFeatureVerificationCheck } from './feature-verification.ts';
import { contains, readModules } from './modules.ts';
import {
  isImportScanned,
  markedModules,
  repositoryImports,
  reviewedModuleTouches,
  type CreateImportResolver,
} from './money-path.ts';
import { fixProofScope } from './prove-fix.ts';
import { reviewDiff, reviewGitText, reviewReader, type ReviewReader } from './review-git.ts';
import { isPlainDocumentPath, isPrivilegedOperatorGuide } from './verify-change.ts';

type Side = 'base' | 'target' | 'head' | 'candidate' | 'reviewed' | 'prospective' | 'change';
type Depth = 1 | 2 | 3 | 4;
type Reason = { readonly rule: string; readonly path: string; readonly side: Side };
type Pair = { readonly base: string; readonly head: string };
type TargetContext = { readonly reviewed: Pair; readonly prospective: Pair };
type PlanRequest = Pair & {
  readonly repo: string;
  readonly targetContext?: TargetContext | undefined;
};
type DependencyFiles = (file: string, runtimeOnly?: boolean) => readonly string[];

export const planCheckNames = [
  'admission-policy-tests',
  'advised-commands',
  'artifact-trust-refusal',
  'authority-refusal',
  'entry-mode-review',
  'exchange-integration',
  'execution-replay',
  'feature-verification',
  'financial-boundaries',
  'fix-proof',
  'full-source-verification',
  'installed-release',
  'integrated-behavior',
  'invariant-proof',
  'model-conformance',
  'pull-request-checks',
  'queue-integration',
  'queue-source-end-states',
  'record-reconciliation',
  'script-tests',
  'secret-scan',
] as const;
type PlanCheck = (typeof planCheckNames)[number] | `model:${string}`;

export interface ReviewPlan extends Pair {
  readonly version: 2;
  readonly mergeBase: string;
  readonly verificationDepth: Depth;
  readonly reviewerCount: 1 | 2;
  readonly requiresFreshReview: boolean;
  readonly checks: readonly PlanCheck[];
  readonly models: readonly string[];
  readonly reasons: readonly Reason[];
  readonly targetContext?: TargetContext | undefined;
}

const git = (cwd: string, ...args: string[]): string =>
  reviewGitText(
    cwd,
    '-c',
    'core.hooksPath=/dev/null',
    '-c',
    'core.symlinks=false',
    '-c',
    'submodule.recurse=false',
    ...args,
  );

function treeEntries(reader: ReviewReader, revision: string) {
  const files = new Map<string, string>();
  for (const [path, entry] of reader.entries(revision))
    if (!entry.startsWith('040000 ')) files.set(path, entry.slice(0, 6));
  return files;
}

function candidateTree(repo: string, base: string, head: string) {
  try {
    return git(repo, 'merge-tree', '--write-tree', '--no-messages', base, head).trim();
  } catch (error) {
    if (error !== null && typeof error === 'object' && 'status' in error && error.status === 1)
      return undefined;
    throw error;
  }
}

function targetContextTrees(repo: string, interval: Pair, context: TargetContext) {
  const { reviewed, prospective } = context;
  if (reviewed.base !== interval.base || prospective.base !== interval.head)
    throw new Error('The reviewed and prospective trees must use the interval endpoints');
  const before = candidateTree(repo, reviewed.base, reviewed.head);
  const after = candidateTree(repo, prospective.base, prospective.head);
  if (!before || !after) throw new Error('Both comparisons need clean merged trees');
  if (
    !reviewDiff(repo, { base: before, head: after }, '--raw').equals(
      reviewDiff(repo, interval, '--raw'),
    )
  )
    throw new Error('The compared trees do not preserve the exact net target change');
  return { before, after };
}

const proofPath = (path: string) =>
  /(?:^|\/)(?:tests?|__tests__)\/|\.(?:spec|test)\.[^/]+$/.test(path);
const directRisks = {
  'direct-authority': [
    'control/src/authority/**/*.ts',
    'control/src/identity/{credentials,sessions}/**/*.ts',
    'control/src/coordination/{card-decision,emergency-stop,live-controls,messaging-decision,owner-programs,paired-phone-decision,proposal-acceptance,proposal-decision}.ts',
    'control/src/contracts/{decision-material,execution-posture}.ts',
  ],
  'direct-financial-calculation': [
    'control/src/contracts/{decimal,valuation}.ts',
    'features/exchange/src/{envelope*,planning*}.ts',
  ],
  'direct-execution': [
    'control/src/actions/**/*.ts',
    'control/src/contracts/operation-contract.ts',
    'harness/connections/src/idempotency.ts',
    'control/src/coordination/{action-worker,cancellation,commitment,execution-start,expiry,financial-support,outcome-recording,plan-storage,reconciliation,restart-classification}.ts',
    'features/exchange/src/{assembly,binding,decision-material,execution-port,interpretation,operations}.ts',
    'features/exchange/src/bindings/**/*.ts',
    'sdk/provider-*/src/{index,assembly,order-submission,trade-client,execution}.ts',
    'apps/local-runtime/src/exchange-lifecycle/**/*.ts',
    'apps/local-runtime/src/adapters/provider-http-transport.ts',
  ],
  'direct-custody': [
    'control/src/resources/{protected-secret-custody,secret}.ts',
    'control/src/contracts/secret-material.ts',
    'control/src/lifecycle/agent-credential-file.ts',
    'harness/client-protocol/src/agent-credential-files.ts',
    'apps/local-runtime/src/adapters/{aes-gcm-payload-codec,configured-protected-secret-custody,passphrase-derivation}.ts',
    'apps/local-runtime/src/connections/{assembly,coinbase,programs}.ts',
    'harness/connections/src/{secret-effects,secret-effect-programs,fulfillment-programs}.ts',
    'interfaces/cli/src/integration/{credential-store,credential-writer}.ts',
    'sdk/provider-*/src/{jwt,signer,signing}.ts',
  ],
  'direct-release-integrity': [
    '.github/workflows/release{,-build}.yml',
    'scripts/ci/release-{bundle,install-script,tarball}.ts',
    'scripts/security/node-artifact.ts',
    'interfaces/cli/src/integration/{release-install,release-stamp}.ts',
    'interfaces/cli/src/release/release-launcher.ts',
  ],
};

function directRisk(path: string) {
  if (proofPath(path)) return undefined;
  return Object.entries(directRisks).find(([, patterns]) =>
    patterns.some((pattern) => posix.matchesGlob(path, pattern)),
  )?.[0];
}

function onlyListLimits(reader: ReviewReader, base: string, head: string, path: string) {
  const normalize = (revision: string) =>
    reader
      .git('show', `${revision}:${path}`)
      .replace(/^(export const ACTION_LIST_(?:DEFAULT|MAXIMUM)_LIMIT = )[1-9][0-9]*;$/gm, '$1;');
  return normalize(base) === normalize(head);
}

const releaseInput = (path: string) =>
  path === '.github/workflows/ci.yml' ||
  path === requiredRegistry ||
  /^(?:\.github\/workflows\/release(?:-build)?\.yml|scripts\/ci\/(?:release-|install-)|scripts\/security\/node-artifact|tests\/integration\/(?:release-|packed-install)|tooling\/verify-stendar\/src\/(?:release-verification|scenarios\/release-install)|interfaces\/cli\/src\/integration\/(?:release-(?:stamp|install)|system-install)|control\/src\/lifecycle\/(?:system-installation|installation-layout))/.test(
    path,
  ) ||
  /^(?:pnpm-lock\.yaml|pnpm-workspace\.yaml)$/.test(path) ||
  /(?:^|\/)package\.json$/.test(path) ||
  /^(?:apps\/(?:local-runtime|phone-page)\/scripts\/build|control\/scripts\/(?:build|publish)|interfaces\/cli\/src\/bin\/stendar\.ts$)/.test(
    path,
  );
const integratedOwners = new Set([
  'package-verification-venue',
  'package-verify-stendar',
  'repository-integration-tests',
  'client-protocol',
  'relay',
  'relay-channel',
  'relay-protocol',
  'messaging',
  'local-runtime-redesign-tests',
  'local-runtime-redesign-fixtures',
]);
const invariantChecks: Readonly<Record<string, readonly PlanCheck[]>> = {
  'control-actions': ['financial-boundaries', 'execution-replay'],
  'control-authority': ['authority-refusal', 'financial-boundaries'],
  'control-identity': ['authority-refusal'],
  'control-books': ['record-reconciliation'],
  'control-audit': ['record-reconciliation'],
  'control-coordination': ['execution-replay', 'authority-refusal'],
  'control-resources': ['authority-refusal'],
  'paired-phone-protocol': ['authority-refusal'],
  'feature-exchange': ['financial-boundaries', 'execution-replay'],
  'provider-coinbase': ['financial-boundaries', 'execution-replay'],
  connections: ['authority-refusal'],
  'local-runtime-exchange-lifecycle': ['financial-boundaries', 'execution-replay'],
  'local-runtime-connections': ['authority-refusal'],
};
const sharedInvariantChecks = [...new Set(Object.values(invariantChecks).flat())];
const trustOwners = new Set(['control-audit', 'paired-phone-protocol']);
const integratedPath = (path: string) =>
  /^(?:\.agents\/skills\/verify-stendar\/|control\/src\/contracts\/)/.test(path) ||
  /(?:^|\/)(?:migrations?|persistence|adapters|protocol)(?:\/|\.ts$)/.test(path);

const protectedProof = (path: string, testPrefixes: readonly string[]) =>
  /^tooling\/verify-stendar\/src\/(?:(?:runner|financial-support|coinbase-fixture-support|scenario-support)\.ts|scenarios\/(?:coinbase-exchange-lifecycle|exchange-lifecycle|connection-enrollment-observation|request-decision|proposal-decision|paired-phone|terminal-rule|messaging-decision|approval-card|audit-evidence|credential-revocation|emergency-stop|standing-authorization|coinbase-market-order|release-install)\.ts)$/.test(
    path,
  ) ||
  (path.endsWith('.ts') && testPrefixes.some((prefix) => path.startsWith(prefix))) ||
  /^tests\/integration\/(?:decision-challenge-policy|secret-reader-policy)\.test\.ts$/.test(path) ||
  /^apps\/local-runtime\/tests\/redesign\/(?:agent-card-|audit-|authority-|books-|call-record|cipher-|coinbase-|configured-protected-|connection-|connections-|control-change-|coordination-|credential-|exchange-|installation-|operation-authority-|paired-phone-|passphrase-|principal-|protected-secret-|service-credential|trusted-time-)/.test(
    path,
  );
const scenarioRegistry = 'tooling/verify-stendar/src/scenarios/registry.ts';
const requiredRegistry = 'tooling/verify-stendar/src/required-end-states.ts';

function onlyAddsTestCases(
  reader: ReviewReader,
  base: string,
  head: string,
  path: string,
): boolean {
  if (!/\.test\.[cm]?[jt]sx?$/.test(path)) return false;
  const previous = reader.git('show', `${base}:${path}`);
  const current = reader.git('show', `${head}:${path}`);
  const source = ts.createSourceFile(path, current, ts.ScriptTarget.Latest, true);
  const additions: ts.Statement[] = [];
  function visit(statements: readonly ts.Statement[]) {
    for (const statement of statements) {
      if (!ts.isExpressionStatement(statement) || !ts.isCallExpression(statement.expression))
        continue;
      const call = statement.expression;
      const [title, callback] = call.arguments;
      if (
        !ts.isIdentifier(call.expression) ||
        !title ||
        !ts.isStringLiteral(title) ||
        !callback ||
        !(ts.isFunctionExpression(callback) || ts.isArrowFunction(callback))
      )
        continue;
      if (call.expression.text === 'describe' && ts.isBlock(callback.body))
        visit(callback.body.statements);
      if (
        ['it', 'test'].includes(call.expression.text) &&
        call.arguments.length === 2 &&
        !previous.includes(statement.getText(source))
      )
        additions.push(statement);
    }
  }
  visit(source.statements);
  let original = current;
  for (const added of additions.reverse())
    original = original.slice(0, added.getFullStart()) + original.slice(added.end);
  return additions.length > 0 && original === previous;
}

function onlyAddsRegistrations(reader: ReviewReader, base: string, head: string, path: string) {
  const previous = reader.git('show', `${base}:${path}`).split('\n');
  const current = reader.git('show', `${head}:${path}`).split('\n');
  let oldLine = 0;
  for (const line of current) {
    if (line === previous[oldLine]) {
      oldLine++;
      continue;
    }
    if (path === scenarioRegistry) {
      if (
        !/^import \{ [A-Za-z]+Scenario \} from '\.\/[a-z0-9-]+\.js';$|^  [A-Za-z]+Scenario,$/.test(
          line,
        ) ||
        current.indexOf(line) !== current.lastIndexOf(line)
      )
        return false;
    } else {
      const entry =
        /^  \{ name: '([a-z0-9-]+)', builds: \['(?:workspace|installed)'(?:, '(?:workspace|installed)')?\], platforms: \['linux'\] \},$/.exec(
          line,
        );
      if (
        !entry ||
        current.filter((candidate) => candidate.includes(`name: '${entry[1]}'`)).length !== 1
      )
        return false;
    }
  }
  return oldLine === previous.length;
}

function dependencyReach(
  importsOf: DependencyFiles,
  files: ReadonlyMap<string, string>,
  changed: readonly string[],
) {
  const pending = new Set(changed);
  const visited = new Set<string>();
  return (root: string) => {
    const reached: string[] = [];
    const stack = [root];
    while (stack.length && pending.size) {
      const file = stack.pop()!;
      if (visited.has(file) || !isImportScanned(file)) continue;
      visited.add(file);
      for (const dependency of importsOf(file)) {
        if (!files.has(dependency)) continue;
        if (pending.delete(dependency)) reached.push(dependency);
        if (!visited.has(dependency)) stack.push(dependency);
      }
    }
    return reached;
  };
}

function protectedRuntimeCaller(
  importsOf: DependencyFiles,
  files: ReadonlyMap<string, string>,
  protectedSources: ReadonlySet<string>,
) {
  const runtimeImports = new Map<string, readonly string[]>();
  return (caller: string): boolean => {
    const visited = new Set<string>();
    const pending = [caller];
    while (pending.length) {
      const file = pending.pop()!;
      if (visited.has(file) || !isImportScanned(file)) continue;
      visited.add(file);
      const dependencies = runtimeImports.get(file) ?? importsOf(file, true);
      runtimeImports.set(file, dependencies);
      for (const dependency of dependencies) {
        if (protectedSources.has(dependency)) return true;
        if (files.has(dependency) && !visited.has(dependency)) pending.push(dependency);
      }
    }
    return false;
  };
}

function classify(
  repo: string,
  { base, head, targetContext }: Omit<PlanRequest, 'repo'>,
  createResolver: CreateImportResolver | undefined,
): ReviewPlan {
  const mergeBase = git(repo, 'merge-base', '--all', base, head).trim();
  if (!/^[\da-f]{40}$/.test(mergeBase)) throw new Error('A unique merge base is required');
  if (targetContext && mergeBase !== base)
    throw new Error('The target interval must start at an ancestor of the live target');
  const reader = reviewReader(repo);
  const comparison = `${mergeBase}..${head}`;
  const paths = reader.changed(comparison).all.sort();
  if (paths.some((path) => path.includes('\uFFFD')))
    throw new Error('Changed path has ambiguous encoding');
  if (!paths.length) throw new Error('No changed paths to classify');
  const before = treeEntries(reader, mergeBase);
  const after = treeEntries(reader, head);
  let verificationDepth: Depth = 1;
  let reviewerCount: ReviewPlan['reviewerCount'] = 1;
  const checks = new Set<PlanCheck>([
    'pull-request-checks',
    'secret-scan',
    'queue-integration',
    'queue-source-end-states',
  ]);
  const integration = selectChangeIntegration({
    cwd: repo,
    base,
    mergeBase,
    head,
    reader,
  });
  if (integration.selected) checks.add('exchange-integration');
  const reasons: Reason[] = [];
  const models = new Set<string>();
  const add = (rule: string, path: string, side: Side, depth: Depth, ...proofs: PlanCheck[]) => {
    verificationDepth = Math.max(verificationDepth, depth) as Depth;
    for (const proof of proofs) checks.add(proof);
    reasons.push({ rule, path, side });
  };

  const plainDocs =
    !integration.selected &&
    paths.every(
      (path) =>
        isPlainDocumentPath(path) &&
        [before, after].every((tree) => !tree.has(path) || tree.get(path) === '100644'),
    );
  const independentCases = new Set(
    paths.filter(
      (path) =>
        before.has(path) && after.has(path) && onlyAddsTestCases(reader, mergeBase, head, path),
    ),
  );
  for (const path of paths) {
    const risk = directRisk(path);
    if (risk) {
      const pagination =
        path === 'control/src/actions/index.ts' &&
        before.get(path) === '100644' &&
        after.get(path) === '100644' &&
        onlyListLimits(reader, mergeBase, head, path);
      if (!pagination) reviewerCount = 2;
      add(
        pagination ? 'action-list-pagination' : risk,
        path,
        'change',
        4,
        risk === 'direct-release-integrity' ? 'artifact-trust-refusal' : 'invariant-proof',
      );
    }
    add(
      plainDocs ? 'plain-product-documentation' : 'source-verification',
      path,
      'change',
      plainDocs ? 1 : 2,
      plainDocs ? 'advised-commands' : 'full-source-verification',
    );
    if (isPrivilegedOperatorGuide(path))
      add('privileged-operator-guidance', path, 'change', 3, 'integrated-behavior');
    if (isPolicyRootPath(path))
      add('review-or-admission-policy', path, 'change', 4, 'admission-policy-tests');
    const registry = path === scenarioRegistry || path === requiredRegistry;
    if (
      before.has(path) &&
      ((protectedProof(path, integration.testPrefixes) && !independentCases.has(path)) ||
        (registry && (!after.has(path) || !onlyAddsRegistrations(reader, mergeBase, head, path))))
    ) {
      add('existing-protected-proof', path, 'change', 4, 'invariant-proof');
    }
    if (risk === 'direct-release-integrity' || releaseInput(path))
      add('installation-or-packaging', path, 'change', 3, 'installed-release');
    if (
      /^(?:\.github\/workflows\/release(?:-build)?\.yml|scripts\/ci\/release-(?:install-script|tarball|contents)|scripts\/security\/node-artifact|interfaces\/cli\/src\/integration\/release-install|tooling\/verify-stendar\/src\/release-verification-entry)/.test(
        path,
      )
    )
      add('release-authenticity', path, 'change', 4, 'artifact-trust-refusal');
    for (const model of relevantSpecifications([path])) {
      models.add(model);
      add('formal-invariant', path, 'change', 4, `model:${model}`);
      if (model === MONEY_SPECIFICATION) checks.add('model-conformance');
    }
    if (path.startsWith('scripts/')) checks.add('script-tests');
  }

  const views: [Side, string, ReadonlyMap<string, string>][] = [
    ['base', mergeBase, before],
    ['head', head, after],
  ];
  if (base !== mergeBase) {
    views.push(['target', base, treeEntries(reader, base)]);
    const candidate = candidateTree(repo, base, head);
    if (candidate !== undefined)
      views.push(['candidate', candidate, treeEntries(reader, candidate)]);
  }
  if (targetContext) {
    const trees = targetContextTrees(repo, { base, head }, targetContext);
    views.push(
      ['reviewed', trees.before, treeEntries(reader, trees.before)],
      ['prospective', trees.after, treeEntries(reader, trees.after)],
    );
  }
  const compared = views.map(([, revision]) => revision);
  git(repo, 'rev-list', '--objects', '--no-walk', '--quiet', ...compared);
  for (const [side, revision, tree] of views) {
    if (side === 'candidate' || side === 'reviewed' || side === 'prospective') {
      const testPrefixes = integration.testPrefixesAt(revision);
      for (const path of paths) {
        if (
          before.has(path) &&
          !independentCases.has(path) &&
          !protectedProof(path, integration.testPrefixes) &&
          protectedProof(path, testPrefixes)
        )
          add('existing-protected-proof', path, side, 4, 'invariant-proof');
      }
      git(repo, 'read-tree', '--reset', '-u', revision);
    } else git(repo, 'checkout', '--quiet', '--detach', revision);
    const modules = readModules(repo);
    const marked = markedModules(modules);
    let resolver: ReturnType<typeof repositoryImports> | undefined;
    const uncertain = new Set<string>();
    const importsOf: DependencyFiles = (file, runtimeOnly) => {
      resolver ??= repositoryImports(repo, {
        dependencyRoot: fileURLToPath(new URL('../../', import.meta.url)),
        createResolver,
      });
      const imports = resolver(file, runtimeOnly);
      if (imports.uncertain && !uncertain.has(file)) {
        uncertain.add(file);
        add(
          'unclassified-protected-dependency',
          file,
          side,
          4,
          'invariant-proof',
          ...sharedInvariantChecks,
        );
      }
      return imports.files;
    };
    const protectedModules = modules.filter(
      (module) => module.moneyPath || module.custody || trustOwners.has(module.id),
    );
    const protectedSources = new Set(
      [...tree.keys()].filter(
        (file) =>
          isImportScanned(file) &&
          protectedModules.some((module) => module.roots.some((root) => contains(root, file))),
      ),
    );
    const callsProtected = protectedRuntimeCaller(importsOf, tree, protectedSources);
    const changed = paths.filter((path) => tree.has(path));
    for (const path of changed) {
      const owner = modules.find((m) => m.roots.some((root) => contains(root, path)));
      if (!owner) throw new Error(`${side}: ${path} has no module owner`);
      if (!['100644', '100755'].includes(tree.get(path)!))
        add('non-regular-entry', path, side, 4, 'entry-mode-review');
      if (
        !owner.tooling &&
        !owner.testOnly &&
        isImportScanned(path) &&
        !protectedSources.has(path) &&
        callsProtected(path)
      )
        add(
          'protected-operation-caller',
          path,
          side,
          4,
          'invariant-proof',
          ...sharedInvariantChecks,
        );
      if (trustOwners.has(owner.id) && !/\.mdx?$/.test(path))
        add(
          'authority-or-economic-record',
          path,
          side,
          4,
          'invariant-proof',
          ...(invariantChecks[owner.id] ?? []),
        );
      if (integratedOwners.has(owner.id) || integratedPath(path))
        add('integration-boundary', path, side, 3, 'integrated-behavior');
    }
    const candidates = changed.filter((path) => !/\.mdx?$/.test(path));
    const targets = candidates.filter(
      (path) => !marked.some((m) => m.roots.some((root) => contains(root, path))),
    );
    for (const touch of reviewedModuleTouches({
      changedFiles: candidates,
      modules: marked,
      trackedFiles: [...tree.keys()],
      importsOf: dependencyReach(importsOf, tree, targets),
    })) {
      const addedProof =
        proofPath(touch.file) && (!before.has(touch.file) || independentCases.has(touch.file));
      add(
        addedProof
          ? 'added-protected-test'
          : touch.importedBy
            ? 'protected-source-dependency'
            : 'protected-module',
        touch.file,
        side,
        addedProof ? 3 : 4,
        addedProof ? 'integrated-behavior' : 'invariant-proof',
        ...(addedProof
          ? []
          : touch.importedBy
            ? sharedInvariantChecks
            : (invariantChecks[touch.module] ??
              (touch.kinds.includes('custody')
                ? (['authority-refusal'] as const)
                : sharedInvariantChecks))),
      );
    }
  }

  const feature = runFeatureVerificationCheck({
    cwd: repo,
    base,
    head,
    mergeBase,
    changedPaths: paths,
    reader,
  });
  for (const change of feature.changes)
    add('public-feature-contract', change, 'change', 2, 'feature-verification');
  const fix = fixProofScope({ cwd: repo, base, head, comparison, reader });
  if (fix.kind !== 'not-applicable')
    add(`regression-proof-${fix.kind}`, fix.fixCommits.join(','), 'change', 2, 'fix-proof');
  return {
    version: 2,
    base,
    head,
    mergeBase,
    verificationDepth,
    reviewerCount,
    requiresFreshReview: verificationDepth >= 3,
    checks: [...checks].sort(),
    models: [...models].sort(),
    reasons,
    ...(targetContext && { targetContext }),
  };
}

export function planChange(
  { repo, base, head, targetContext }: PlanRequest,
  { createResolver }: { readonly createResolver?: CreateImportResolver } = {},
): ReviewPlan {
  for (const sha of new Set([
    base,
    head,
    ...(targetContext ? [targetContext.reviewed.head, targetContext.prospective.head] : []),
  ]))
    if (
      !/^[\da-f]{40}$/.test(sha) ||
      git(repo, 'rev-parse', '--verify', `${sha}^{commit}`).trim() !== sha
    )
      throw new Error('review:plan requires full commit SHAs present in the source repository');
  const scratch = mkdtempSync(join(tmpdir(), 'stendar-review-plan-'));
  try {
    const checkout = join(scratch, 'source');
    git(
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
    return classify(checkout, { base, head, targetContext }, createResolver);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const index = args.indexOf('--repo');
  const repo = index === -1 ? process.cwd() : args.splice(index, 2)[1];
  if (!repo || args.length !== 2)
    throw new Error(
      'usage: node scripts/ci/review-plan.ts <baseSHA> <headSHA> [--repo <checkout>]',
    );
  const [base, head] = args as [string, string];
  console.log(JSON.stringify(planChange({ repo, base, head }), null, 2));
}
