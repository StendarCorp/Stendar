import { fileURLToPath } from 'node:url';
import { modulesAt, readAt } from './feature-verification.ts';
import { custodySourceRoots, modulesPath, moneyPathSourceRoots, readModules } from './modules.ts';
import { reviewGitText } from './review-git.ts';
import { decodeExchangePolicy, readIntegrationSelection } from './select-scope.ts';

const selectionFile = 'scripts/ci/integration-selection.json';
const defaultModules = readModules(fileURLToPath(new URL('../..', import.meta.url)));
const defaultPolicy = readIntegrationSelection();

function integrationRoots(
  modules = defaultModules,
  { harnessRoots, testPrefixes }: ReturnType<typeof decodeExchangePolicy> = defaultPolicy,
) {
  const moneyRoots = moneyPathSourceRoots(modules);
  if (!moneyRoots.length) throw new Error(`${modulesPath} marks no money-path source root`);
  return {
    changedRoots: [...moneyRoots, ...custodySourceRoots(modules), ...harnessRoots],
    testPrefixes,
  };
}

export const integrationSelection = integrationRoots();

function touchesRoots(paths: readonly string[], roots: readonly string[]): boolean {
  return paths.some((path) =>
    roots.some((root) => path === root || path.startsWith(root.endsWith('-') ? root : root + '/')),
  );
}

function sameEntries(left: readonly string[], right: readonly string[]): boolean {
  const leftSet = new Set(left);
  const rightSet = new Set(right);
  return leftSet.size === rightSet.size && [...leftSet].every((entry) => rightSet.has(entry));
}

function integrationFiles(tracked: readonly string[], prefixes: readonly string[]): string[] {
  return tracked
    .filter(
      (file) => file.endsWith('.test.ts') && prefixes.some((prefix) => file.startsWith(prefix)),
    )
    .sort();
}

export function selectIntegrationFiles({
  changedPaths,
  trackedFiles,
  modules,
}: {
  readonly changedPaths: readonly string[];
  readonly trackedFiles: readonly string[];
  readonly modules?: ReturnType<typeof readModules> | undefined;
}) {
  const { changedRoots, testPrefixes } = integrationRoots(modules);
  return {
    selected: touchesRoots(changedPaths, changedRoots),
    files: integrationFiles(trackedFiles, testPrefixes),
  };
}

function policyInputs(cwd: string, commit: string) {
  const source = readAt({ cwd, commit }, selectionFile);
  return {
    modules: modulesAt({ cwd, commit }),
    policy: source === undefined ? undefined : decodeExchangePolicy(JSON.parse(source)),
  };
}

export function selectChangeIntegration({
  cwd,
  base,
  mergeBase,
  head,
}: {
  readonly cwd: string;
  readonly base: string;
  readonly mergeBase: string;
  readonly head: string;
}) {
  const previous = policyInputs(cwd, mergeBase);
  const checkedRoots = (commit: string) => {
    const current = policyInputs(cwd, commit);
    if (previous.modules && !current.modules)
      throw new Error(`Restore ${modulesPath} at ${commit}`);
    if (previous.policy && !current.policy)
      throw new Error(`Restore ${selectionFile} at ${commit}`);
    return integrationRoots(current.modules, current.policy);
  };
  const before = integrationRoots(previous.modules, previous.policy);
  const after = checkedRoots(head);
  const changed = (filter: string) =>
    reviewGitText(cwd, 'diff', '--no-renames', '--name-only', '-z', filter, mergeBase, head, '--')
      .split('\0')
      .filter(Boolean);
  const oldPaths = changed('--diff-filter=a');
  const newPaths = changed('--diff-filter=d');
  const comparisons = [
    { roots: before, paths: oldPaths },
    { roots: after, paths: newPaths },
    { roots: base === mergeBase ? before : checkedRoots(base), paths: [...oldPaths, ...newPaths] },
  ];
  const testPrefixes = [...new Set(comparisons.flatMap(({ roots }) => roots.testPrefixes))];
  return {
    selected:
      !sameEntries(before.changedRoots, after.changedRoots) ||
      !sameEntries(before.testPrefixes, after.testPrefixes) ||
      comparisons.some(({ roots, paths }) => touchesRoots(paths, roots.changedRoots)),
    testPrefixes,
    testPrefixesAt: (revision: string) => {
      for (const file of [selectionFile, modulesPath]) {
        const entry = reviewGitText(cwd, 'ls-tree', '-z', revision, '--', file);
        if (entry && !/^100(?:644|755) blob /.test(entry))
          throw new Error(`${file} must be a regular file at ${revision}`);
      }
      return checkedRoots(revision).testPrefixes;
    },
    filesIn: (trackedFiles: readonly string[]) => integrationFiles(trackedFiles, testPrefixes),
  };
}
