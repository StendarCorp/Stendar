import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { isPolicyRootPath } from '../security/policy-root.ts';
import { contains, readModules } from './modules.ts';
import { moneyPathTouches, repositoryImports } from './money-path.ts';
import { deriveWorkspacePackages } from './repository-facts.ts';
import { fullSha } from './review-decision.ts';
import { reviewDiff, reviewGit, reviewGitText } from './review-git.ts';
import { createTypeScriptImportResolver } from './typescript-import-resolver.ts';

type Pair = { readonly base: string; readonly head: string };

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
const unscannedSource = /\.(?:astro|mdx|svelte|vue|html?)$/;

function workspacePackages(checkout: string) {
  const packages = ['.', ...deriveWorkspacePackages(checkout).map(({ path }) => path)];
  return (path: string) =>
    packages
      .filter((directory) => directory === '.' || contains(directory, path))
      .reduce((longest, directory) => (directory.length > longest.length ? directory : longest));
}

function owners(
  modules: ReturnType<typeof readModules>,
  packageOf: ReturnType<typeof workspacePackages>,
  paths: readonly string[],
) {
  const owned = new Map<string, string>();
  for (const path of paths) {
    const containing = modules.filter((module) =>
      module.roots.some((root) => contains(root, path)),
    );
    if (!containing.length) return { unmapped: path };
    for (const { id } of containing) owned.set(`module ${id}`, path);
    owned.set(`workspace package ${packageOf(path)}`, path);
  }
  return { owned };
}

const regularEntry = /^100(?:644|755)$/;

function attachedDocumentation(node: ts.Node): ts.JSDoc[] {
  const attached: unknown = 'jsDoc' in node ? node.jsDoc : undefined;
  if (!Array.isArray(attached)) return [];
  return attached.filter(
    (doc: unknown): doc is ts.JSDoc =>
      typeof doc === 'object' && doc !== null && 'kind' in doc && doc.kind === ts.SyntaxKind.JSDoc,
  );
}

function declarationReferences(checkout: string, file: string) {
  const source = ts.createSourceFile(
    file,
    readFileSync(join(checkout, file), 'utf8'),
    ts.ScriptTarget.Latest,
    true,
  );
  const references = [
    ...source.referencedFiles.map(({ fileName }) => `reference path ${fileName}`),
    ...source.typeReferenceDirectives.map(({ fileName }) => `reference types ${fileName}`),
    ...source.libReferenceDirectives.map(({ fileName }) => `reference lib ${fileName}`),
  ];
  if (!ts.isExternalModule(source)) references.push('global script declarations');
  const documented = /\.[cm]?jsx?$/.test(file);
  const documentation = (node: ts.Node) => {
    if (ts.isImportTypeNode(node)) references.push(`documentation type ${node.argument.getText()}`);
    if (ts.isJSDocImportTag(node))
      references.push(`documentation import ${node.moduleSpecifier.getText()}`);
    ts.forEachChild(node, documentation);
  };
  const visit = (node: ts.Node) => {
    if (
      ts.isModuleDeclaration(node) &&
      (ts.isStringLiteral(node.name) || (node.flags & ts.NodeFlags.GlobalAugmentation) !== 0)
    )
      references.push(`ambient module ${node.name.text}`);
    if (ts.isNamespaceExportDeclaration(node))
      references.push(`global namespace ${node.name.text}`);
    if (documented) for (const doc of attachedDocumentation(node)) documentation(doc);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return references;
}

function syntaxError(checkout: string, file: string) {
  const text = readFileSync(join(checkout, file), 'utf8');
  const { diagnostics = [] } = ts.transpileModule(text, {
    fileName: file.replace(/\.d(\.[cm]?ts)$/, '$1'),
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
  const packageOf = workspacePackages(checkout);
  const [target, reviewed] = [landed, reviewedPaths].map((paths) =>
    owners(modules, packageOf, paths),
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

  const modes = new Map(
    scratchGit(checkout, 'ls-files', '--stage', '-z')
      .split('\0')
      .filter(Boolean)
      .map((entry) => {
        const tab = entry.indexOf('\t');
        return [entry.slice(tab + 1), entry.slice(0, 6)] as const;
      }),
  );
  const importsOf = repositoryImports(checkout, {
    dependencyRoot: fileURLToPath(new URL('../../', import.meta.url)),
    createResolver: (options) => {
      const resolver = createTypeScriptImportResolver(options);
      return {
        resolve: (file) => [
          ...resolver.resolve(file),
          ...declarationReferences(checkout, file).map((specifier) => ({
            kind: 'unresolved' as const,
            specifier,
            typeOnly: true,
          })),
        ],
      };
    },
  });
  const reach = (from: readonly string[], to: ReadonlySet<string>) => {
    const pending = from.filter((file) => modes.has(file)).map((file) => [file, file] as const);
    const visited = new Set<string>();
    while (pending.length) {
      const [file, root] = pending.pop()!;
      if (visited.has(file)) continue;
      visited.add(file);
      if (!regularEntry.test(modes.get(file) ?? '')) return `${file} is not a regular file in Git`;
      if (unscannedSource.test(file))
        return `${file} can import code that the resolver does not read`;
      if (!scannedSource.test(file)) continue;
      if (syntaxError(checkout, file)) return `${file} does not parse`;
      const imports = importsOf(file);
      if (imports.uncertain) return `the imports of ${file} could not be classified`;
      for (const dependency of imports.files) {
        if (to.has(dependency)) return `${root} imports ${dependency}`;
        if (!modes.has(dependency))
          return `${file} imports ${dependency}, which is not in the tree`;
        pending.push([dependency, root]);
      }
    }
    return undefined;
  };
  return reach(reviewedPaths, new Set(landed)) ?? reach(landed, new Set(reviewedPaths));
}

function inScratchClone<T>(repo: string, use: (checkout: string) => T): T {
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
    return use(checkout);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export function refreshCoupling(
  repo: string,
  context: { readonly reviewed: Pair; readonly prospective: Pair },
  landed: readonly string[],
  reviewedPaths: readonly string[],
): string | undefined {
  return inScratchClone(repo, (checkout) => {
    for (const [side, { base, head }] of Object.entries(context)) {
      const tree = scratchGit(checkout, 'merge-tree', '--write-tree', '--no-messages', base, head);
      scratchGit(checkout, 'read-tree', '--reset', '-u', tree.trim());
      const coupling = couplingInTree(checkout, landed, reviewedPaths);
      if (coupling) return `${coupling} in the ${side} tree`;
    }
    return undefined;
  });
}

const changedPaths = (repo: string, pair: Pair) =>
  reviewDiff(repo, pair, '--name-only').toString('utf8').split('\0').filter(Boolean);

export function verifiedRefreshProblem(
  repo: string,
  verified: Pair,
  current: Pair,
): string | undefined {
  const merges = mainMergeProblem(repo, current.base, current.head, verified.head);
  if (merges) return merges;
  if (
    attempt(() => reviewGit(repo, 'merge-base', '--is-ancestor', verified.base, current.base)) ===
    undefined
  )
    return `Main ${current.base} does not extend the verified base ${verified.base}`;
  const mergeBase = reviewGitText(repo, 'merge-base', '--all', verified.base, verified.head).trim();
  if (!fullSha(mergeBase)) return 'The verified pair has no unique merge base';
  const change = { base: mergeBase, head: verified.head };
  const landed = new Set(changedPaths(repo, { base: verified.base, head: current.base }));
  const paths = changedPaths(repo, change);
  const overlap = paths.find((path) => landed.has(path));
  if (overlap) return `Main also changed ${overlap}`;
  if (!reviewDiff(repo, change, '--raw').equals(reviewDiff(repo, current, '--raw')))
    return 'The refresh changed the paths, modes or contents of the verified change';
  const [touch] = inScratchClone(repo, (checkout) => {
    scratchGit(checkout, 'checkout', '--quiet', '--detach', current.head);
    return moneyPathTouches({
      cwd: checkout,
      changedFiles: paths,
      dependencyRoot: fileURLToPath(new URL('../../', import.meta.url)),
    });
  });
  return touch && `${touch.file} touches the ${touch.kinds.join(' and ')} module ${touch.module}`;
}
