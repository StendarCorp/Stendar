import { fileURLToPath } from 'node:url';
import { modulesAt } from './feature-verification.ts';
import { custodySourceRoots, modulesPath, moneyPathSourceRoots, readModules } from './modules.ts';
import { reviewReader, type ReviewReader } from './review-git.ts';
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

function policyInputs(reader: ReviewReader, commit: string) {
  const source = reader.file(commit, selectionFile);
  return {
    modules: modulesAt({ reader, commit }),
    policy: source === undefined ? undefined : decodeExchangePolicy(JSON.parse(source)),
  };
}

export function selectChangeIntegration({
  cwd,
  base,
  mergeBase,
  head,
  reader = reviewReader(cwd),
}: {
  readonly cwd: string;
  readonly base: string;
  readonly mergeBase: string;
  readonly head: string;
  readonly reader?: ReviewReader;
}) {
  const previous = policyInputs(reader, mergeBase);
  const checkedRoots = (commit: string) => {
    const current = policyInputs(reader, commit);
    if (previous.modules && !current.modules)
      throw new Error(`Restore ${modulesPath} at ${commit}`);
    if (previous.policy && !current.policy)
      throw new Error(`Restore ${selectionFile} at ${commit}`);
    return integrationRoots(current.modules, current.policy);
  };
  const before = integrationRoots(previous.modules, previous.policy);
  const after = checkedRoots(head);
  const { before: oldPaths, after: newPaths } = reader.changed(`${mergeBase}..${head}`);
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
        const entry = reader.entries(revision).get(file);
        if (entry && !/^100(?:644|755) blob /.test(entry))
          throw new Error(`${file} must be a regular file at ${revision}`);
      }
      return checkedRoots(revision).testPrefixes;
    },
    filesIn: (trackedFiles: readonly string[]) => integrationFiles(trackedFiles, testPrefixes),
  };
}
