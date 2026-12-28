import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { manifestDependencySections } from '../security/ioc-rules.ts';
import { workspaceManifests } from './repository-facts.ts';
import { selectCiScope } from './select-scope.ts';
import { createTypeScriptImportResolver, type ImportEdge } from './typescript-import-resolver.ts';

const repoRoot = process.cwd();
const manifests = [...workspaceManifests(repoRoot)].map(([directory, manifest]) => ({
  name: manifest.name,
  path: directory,
  declares: manifestDependencySections.flatMap((section) => Object.keys(manifest[section] ?? {})),
}));
type Package = (typeof manifests)[number];
const packages = manifests.filter(({ path: directory }) => directory !== '.');

const ownerOf = (file: string): Package | undefined =>
  packages.find((candidate) => file.startsWith(`${candidate.path}/`));

const declaredReach = (from: Package): ReadonlySet<Package> => {
  const reached = new Set([from]);
  for (const { declares } of reached) {
    for (const dependency of packages) {
      if (declares.includes(dependency.name)) reached.add(dependency);
    }
  }
  return reached;
};

const runsEveryPackage = new Set(
  manifests
    .filter(({ path: directory }) => directory === '.')
    .flatMap((root) => [...declaredReach(root)]),
);

const selectedWith = (owner: Package): ReadonlySet<Package> =>
  new Set([...runsEveryPackage, ...declaredReach(owner)]);

const mayReadUndeclared = (file: string, reach: ReadonlySet<Package>): boolean => {
  const text = readFileSync(path.join(repoRoot, file), 'utf8');
  if (/\bimport\s*\(|\brequire\s*[.(]|\bcreateRequire\b/u.test(text)) return true;
  return [...text.matchAll(/['"`](\.\.?\/[^'"`]*)['"`]/gu)].some(([, specifier = '']) => {
    const target = ownerOf(`${path.posix.join(path.posix.dirname(file), specifier)}/`);
    return target !== undefined && !reach.has(target);
  });
};

const loadersOutsideWorkspaceSource = [
  'apps/local-runtime/tests/fixtures/redesign/trusted-migration-ledger.ts: import(pathToFileURL(modulePath).href)',
  'control/scripts/compile-typescript.ts: typescript/bin/tsc',
  "interfaces/cli/tests/internal-program.test.ts: createRequire(path.join(packageRoot, 'package.json')).resolve('local-runtime')",
  "interfaces/cli/tests/pty-driver.ts: createRequire(join(tsxDirectory, 'package.json'))('esbuild')",
];

const gitIgnored = (files: readonly string[]): ReadonlySet<string> => {
  const { status, stdout, stderr } = spawnSync('git', ['check-ignore', '-z', '--stdin'], {
    cwd: repoRoot,
    encoding: 'utf8',
    input: files.join('\0'),
  });
  if (status !== 0 && status !== 1) throw new Error(`git check-ignore failed: ${stderr}`);
  return new Set(stdout.split('\0').filter(Boolean));
};

const relativeTarget = (file: string, edge: ImportEdge): string | undefined =>
  edge.kind !== 'path-literal' && !('expression' in edge) && /^\.\.?\//u.test(edge.specifier)
    ? path.posix.join(path.posix.dirname(file), edge.specifier)
    : undefined;

const describeUnfollowed = (file: string, edge: ImportEdge): string =>
  `${file}: ${'expression' in edge ? edge.expression : edge.specifier}`;

describe('CI selection for a package that imports another one without declaring it', () => {
  it(
    'runs the importing package when a pull request changes only a file it reads that way',
    { timeout: 120_000 },
    () => {
      const resolver = createTypeScriptImportResolver({ repoRoot });
      const unfollowed = new Set<string>();
      const followed = new Map<string, readonly string[]>();
      const importsOf = (file: string): readonly string[] => {
        const known = followed.get(file);
        if (known !== undefined) return known;
        const edges = resolver.resolve(file);
        const buildOutput = gitIgnored(edges.flatMap((edge) => relativeTarget(file, edge) ?? []));
        const files = edges.flatMap((edge) => {
          const target = relativeTarget(file, edge);
          if (target !== undefined && buildOutput.has(target)) {
            followed.set(target, []);
            return [target];
          }
          if (edge.kind === 'repository') return [edge.resolvedFile, ...edge.reExportChain];
          if (edge.kind !== 'external' && edge.kind !== 'path-literal')
            unfollowed.add(describeUnfollowed(file, edge));
          return [];
        });
        followed.set(file, files);
        return files;
      };

      const readsOf = new Map<Package, Set<string>>();
      const sources = execFileSync('git', ['ls-files', '-z'], {
        cwd: repoRoot,
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
      })
        .split('\0')
        .filter((file) => /\.[cm]?[jt]sx?$/u.test(file));
      for (const file of sources) {
        const owner = ownerOf(file);
        if (owner === undefined) continue;
        const reach = selectedWith(owner);
        if (!mayReadUndeclared(file, reach)) continue;
        for (const read of importsOf(file)) {
          const source = ownerOf(read);
          if (source === undefined || reach.has(source)) continue;
          readsOf.set(owner, (readsOf.get(owner) ?? new Set()).add(read));
        }
      }

      const unselected: string[] = [];
      for (const [owner, reads] of readsOf) {
        const reach = selectedWith(owner);
        for (const read of reads) {
          for (const next of importsOf(read)) reads.add(next);
          const source = ownerOf(read);
          if (source === undefined || reach.has(source)) continue;
          const scope = selectCiScope({
            event: 'pull_request',
            changed: [read],
            packages,
            affectedPackages: packages
              .filter((candidate) => declaredReach(candidate).has(source))
              .map(({ name }) => name),
          });
          if (scope.affected && !scope.packages.includes(owner.name))
            unselected.push(`${owner.name} reads ${read}`);
        }
      }

      const found = [...readsOf].flatMap(([owner, reads]) =>
        [...reads].map((read) => `${owner.name} reads ${read}`),
      );
      expect(found).toContain('local-runtime reads apps/phone-page/src/paired-link.ts');
      expect(unselected).toEqual([]);
      expect([...unfollowed].toSorted()).toEqual(loadersOutsideWorkspaceSource);
    },
  );
});
