import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { isPolicyRootPath } from '../security/policy-root.ts';
import { manifestDependencySections, parseDependencyConfiguration } from '../security/ioc-rules.ts';
import { contains, readModules } from './modules.ts';
import { repositoryImports } from './money-path.ts';
import { deriveWorkspacePackages, isRecord } from './repository-facts.ts';
import { reviewGit, reviewGitText } from './review-git.ts';
import { createTypeScriptImportResolver } from './typescript-import-resolver.ts';

type Pair = { readonly base: string; readonly head: string };
type Manifest = Readonly<Record<string, unknown>>;

const attempt = <T>(read: () => T) => {
  try {
    return read();
  } catch {
    return undefined;
  }
};

export function mainMergeProblem(cwd: string, base: string, head: string, from: string) {
  const steps = (
    attempt(() =>
      reviewGitText(cwd, 'rev-list', '--first-parent', '--parents', `${from}..${head}`),
    ) ?? ''
  )
    .split('\n')
    .filter(Boolean)
    .map((line) => line.split(' '));
  if (steps.length === 0 || steps.at(-1)?.[1] !== from)
    return `Head ${head} does not extend the last reviewed head ${from}`;
  for (const [commit, first, second, ...extra] of steps) {
    if (
      !commit ||
      !first ||
      !second ||
      extra.length > 0 ||
      attempt(() => reviewGit(cwd, 'merge-base', '--is-ancestor', second, base)) === undefined
    )
      return `Commit ${String(commit)} is not a merge of main`;
    const merged = attempt(() => reviewGitText(cwd, 'merge-tree', '--write-tree', first, second));
    if (merged?.trim() !== reviewGitText(cwd, 'rev-parse', `${commit}^{tree}`).trim())
      return `Merge ${commit} differs from a clean automatic merge of main`;
  }
  if (steps[0]?.[2] !== base) return `Head ${head} does not merge the current main ${base}`;
  return undefined;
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

export function repositoryWideInput(paths: Iterable<string>) {
  for (const path of paths) {
    const input =
      repositoryWideInputs.find(([, patterns]) =>
        patterns.some((pattern) => posix.matchesGlob(path, pattern)),
      )?.[0] ?? (isPolicyRootPath(path) ? 'review or admission policy' : undefined);
    if (input) return `${input} input ${path}`;
  }
  return undefined;
}

const scratchGit = (cwd: string, ...args: string[]) =>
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

const scannedSource = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const declarationSource = /\.d\.[cm]?ts$/;
const unscannedSource = /\.(?:astro|mdx|svelte|vue|html?)$/;
const packageSpecifier = /^((?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*)(?:\/[^/].*)?$/i;
const lockedVersion =
  /^(?:((?:@[^/@]+\/)?[^/@]+)@)?(\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?)(?:\(|$)/;
const sha512 = /^sha512-[A-Za-z0-9+/]{86}==$/;

function field(record: unknown, key: string): unknown {
  return isRecord(record) && Object.hasOwn(record, key) ? record[key] : undefined;
}

function workspaceTree(checkout: string) {
  const packages = ['.', ...deriveWorkspacePackages(checkout).map(({ path }) => path)].map(
    (path) => {
      const manifest: unknown = JSON.parse(
        readFileSync(join(checkout, path, 'package.json'), 'utf8'),
      );
      if (!isRecord(manifest)) throw new Error(`${path}/package.json is not an object`);
      return { path, manifest: manifest as Manifest };
    },
  );
  const lockfile = join(checkout, 'pnpm-lock.yaml');
  const lock = existsSync(lockfile)
    ? parseDependencyConfiguration(readFileSync(lockfile, 'utf8'))
    : undefined;
  const workspaceNames = new Set(
    packages.flatMap(({ manifest: { name } }) => (typeof name === 'string' ? [name] : [])),
  );
  const owning = (path: string) =>
    packages
      .filter(({ path: directory }) => directory === '.' || contains(directory, path))
      .reduce((longest, entry) => (entry.path.length > longest.path.length ? entry : longest));
  const pinned = ({ path, manifest }: (typeof packages)[number], name: string) => {
    if (field(lock, 'lockfileVersion') !== '9.0') return false;
    const importer = field(field(lock, 'importers'), path);
    return manifestDependencySections.some((section) => {
      const specifier = field(field(manifest, section), name);
      const locked = field(field(importer, section), name);
      const version = lockedVersion.exec(String(field(locked, 'version')));
      const target = version?.[1] ?? name;
      const resolution = field(
        field(field(lock, 'packages'), `${target}@${version?.[2]}`),
        'resolution',
      );
      return (
        typeof specifier === 'string' &&
        field(locked, 'specifier') === specifier &&
        version !== null &&
        !workspaceNames.has(target) &&
        isRecord(resolution) &&
        Object.keys(resolution).length === 1 &&
        typeof field(resolution, 'integrity') === 'string' &&
        sha512.test(String(field(resolution, 'integrity')))
      );
    });
  };
  const registryPackage = (file: string, specifier: string) => {
    const name = packageSpecifier.exec(specifier)?.[1];
    if (!name || workspaceNames.has(name)) return false;
    return pinned(owning(file), name) || pinned(packages[0]!, name);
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

function syntaxError(checkout: string, file: string) {
  const text = readFileSync(join(checkout, file), 'utf8');
  const { diagnostics = [] } = ts.transpileModule(text, {
    fileName: file,
    reportDiagnostics: true,
    compilerOptions: { allowJs: true, jsx: ts.JsxEmit.Preserve },
  });
  return diagnostics.length > 0;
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
  for (const path of landed) {
    const financial = modules.find(
      (module) =>
        (module.moneyPath || module.custody) && module.roots.some((root) => contains(root, path)),
    );
    if (financial) return `${path} changes the money-path or custody module ${financial.id}`;
  }
  for (const [owner, path] of target.owned) {
    const other = reviewed.owned.get(owner);
    if (other) return `${path} and ${other} share the ${owner}`;
  }

  const files = new Set(scratchGit(checkout, 'ls-files', '-z').split('\0').filter(Boolean));
  for (const path of [...landed, ...reviewedPaths])
    if (files.has(path) && unscannedSource.test(path))
      return `${path} can import code that the resolver does not read`;
  const importsOf = repositoryImports(checkout, {
    dependencyRoot: fileURLToPath(new URL('../../', import.meta.url)),
    createResolver: (options) => {
      const resolver = createTypeScriptImportResolver(options);
      return {
        resolve: (file) =>
          resolver.resolve(file).map((edge) =>
            edge.kind === 'unresolved' &&
            workspace.registryPackage(edge.reExportChain?.at(-1) ?? file, edge.specifier)
              ? {
                  kind: 'external' as const,
                  specifier: edge.specifier,
                  packageName: packageSpecifier.exec(edge.specifier)?.[1],
                  reExportChain: edge.reExportChain ?? [],
                  typeOnly: edge.typeOnly,
                }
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
      if (visited.has(file) || !scannedSource.test(file) || declarationSource.test(file)) continue;
      visited.add(file);
      if (syntaxError(checkout, file)) return `${file} does not parse`;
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

export function refreshCoupling(
  repo: string,
  context: { readonly reviewed: Pair; readonly prospective: Pair },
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
