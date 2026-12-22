import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { manifestDependencySections, parseDependencyConfiguration } from '../security/ioc-rules.ts';
import { contains, modulesPath, readModules, registrationInventoryInputs } from './modules.ts';
import { deriveWorkspacePackages, isRecord } from './repository-facts.ts';
import {
  createTypeScriptImportResolver,
  type TypeScriptImportResolver,
  type TypeScriptImportResolverOptions,
} from './typescript-import-resolver.ts';

type ModuleRecord = ReturnType<typeof readModules>[number];

export type MarkedModule = {
  readonly id: string;
  readonly kinds: readonly string[];
  readonly roots: readonly string[];
};

export type ModuleTouch = {
  readonly module: string;
  readonly kinds: readonly string[];
  readonly file: string;
  readonly importedBy: string | null;
};

const markings = [
  { field: 'moneyPath', kind: 'money path' },
  { field: 'custody', kind: 'custody' },
] as const;
const sourceFilePattern = /\.(?:[cm]?ts|tsx|[cm]?js)$/;
const declarationFilePattern = /\.d\.[cm]?ts$/;
const testFile = /(?:^|\/)(?:tests?|__tests__)\/|\.test\.[cm]?[jt]sx?$/;
const documentationPattern = /\.mdx?$/;

export class MoneyPathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MoneyPathError';
  }
}

export function markedModules(modules: readonly ModuleRecord[]): MarkedModule[] {
  const marked = modules.flatMap((entry): MarkedModule[] => {
    const kinds = markings.flatMap(({ field, kind }) => (entry[field] === true ? [kind] : []));
    return kinds.length === 0 ? [] : [{ id: entry.id, kinds, roots: entry.roots }];
  });
  if (marked.length === 0)
    throw new MoneyPathError(
      `${modulesPath} marks no module moneyPath or custody; restore the markings`,
    );
  return marked;
}

function ownerOf(file: string, modules: readonly MarkedModule[]): MarkedModule | undefined {
  return modules.find((module) => module.roots.some((root) => contains(root, file)));
}

export function isImportScanned(file: string): boolean {
  return sourceFilePattern.test(file) && !declarationFilePattern.test(file) && !testFile.test(file);
}

export function reviewedModuleTouches({
  changedFiles,
  modules,
  trackedFiles,
  importsOf,
}: {
  readonly changedFiles: readonly string[];
  readonly modules: readonly MarkedModule[];
  readonly trackedFiles: readonly string[];
  readonly importsOf: (file: string) => readonly string[];
}): ModuleTouch[] {
  const reviewed = changedFiles.filter((file) => !documentationPattern.test(file));
  const touches: ModuleTouch[] = [];
  const reached = new Set<string>();
  for (const file of reviewed) {
    if (registrationInventoryInputs.includes(file)) {
      touches.push({
        module: 'registration-inventory',
        kinds: ['custody'],
        file,
        importedBy: null,
      });
      reached.add(file);
      continue;
    }
    const owner = ownerOf(file, modules);
    if (owner) {
      touches.push({ module: owner.id, kinds: owner.kinds, file, importedBy: null });
      reached.add(file);
    }
  }
  const pending = new Set(reviewed.filter((file) => !reached.has(file)));
  if (pending.size === 0) return touches;
  for (const importer of trackedFiles) {
    if (pending.size === 0) break;
    const owner = ownerOf(importer, modules);
    if (!owner || !isImportScanned(importer)) continue;
    for (const imported of importsOf(importer)) {
      if (!pending.has(imported)) continue;
      pending.delete(imported);
      touches.push({ module: owner.id, kinds: owner.kinds, file: imported, importedBy: importer });
    }
  }
  return touches;
}

export type CreateImportResolver = (
  options: TypeScriptImportResolverOptions,
) => Pick<TypeScriptImportResolver, 'resolve'>;

function readRegularFile(file: string) {
  return lstatSync(file, { throwIfNoEntry: false })?.isFile()
    ? readFileSync(file, 'utf8')
    : undefined;
}

function own(record: unknown, key: string): unknown {
  return isRecord(record) && Object.hasOwn(record, key) ? record[key] : undefined;
}

const packageNamespace =
  /^((?:@[a-z0-9][a-z0-9_.-]*\/)?[a-z0-9][a-z0-9_.-]*)(?:\/[A-Za-z0-9_@-][A-Za-z0-9_@.-]*)*$/;
const registrySpecifier = /^(?:catalog:[A-Za-z0-9_-]*|[~^<>=*v0-9][ A-Za-z0-9*.~^<>=|+-]*)$/;
const lockedRegistryVersion = /^(\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?(?:\+[A-Za-z0-9.-]+)?)(?:\(|$)/;

function externalNamespaceLookup(
  repoRoot: string,
): NonNullable<TypeScriptImportResolverOptions['lockedExternalPackage']> {
  const load = () => {
    const source = readRegularFile(join(repoRoot, 'pnpm-lock.yaml'));
    const lock = source === undefined ? undefined : parseDependencyConfiguration(source);
    if (lock?.lockfileVersion !== '9.0') return null;
    const workspace = deriveWorkspacePackages(repoRoot);
    const rootSource = readRegularFile(join(repoRoot, 'package.json'));
    if (rootSource === undefined) return null;
    const root: unknown = JSON.parse(rootSource);
    return {
      lock,
      workspacePaths: new Set(['', ...workspace.map(({ path }) => path)]),
      workspaceNames: new Set([own(root, 'name'), ...workspace.map(({ name }) => name)]),
      manifests: new Map<string, unknown>([['', root]]),
    };
  };
  let facts: ReturnType<typeof load> | undefined;
  return ({ packagePath, specifier }) => {
    const packageName = packageNamespace.exec(specifier)?.[1];
    if (!packageName) return undefined;
    if (facts === undefined) facts = load();
    if (!facts || !facts.workspacePaths.has(packagePath) || facts.workspaceNames.has(packageName))
      return undefined;
    if (!facts.manifests.has(packagePath)) {
      const manifest = readRegularFile(join(repoRoot, packagePath, 'package.json'));
      facts.manifests.set(packagePath, manifest === undefined ? undefined : JSON.parse(manifest));
    }
    const manifest = facts.manifests.get(packagePath);
    let section: (typeof manifestDependencySections)[number] | undefined;
    for (const field of manifestDependencySections) {
      if (own(own(manifest, field), packageName) === undefined) continue;
      if (section) return undefined;
      section = field;
    }
    if (!section) return undefined;
    const importer = own(facts.lock.importers, packagePath || '.');
    const spec = own(own(manifest, section), packageName);
    const entry = own(own(importer, section), packageName);
    const version = own(entry, 'version');
    if (
      typeof spec !== 'string' ||
      !registrySpecifier.test(spec) ||
      own(entry, 'specifier') !== spec ||
      typeof version !== 'string'
    )
      return undefined;
    const pinned = lockedRegistryVersion.exec(version)?.[1];
    if (!pinned || !isRecord(own(facts.lock.snapshots, `${packageName}@${version}`)))
      return undefined;
    const packageRecord = own(facts.lock.packages, `${packageName}@${pinned}`);
    const resolution = own(packageRecord, 'resolution');
    const integrity = own(resolution, 'integrity');
    return isRecord(resolution) &&
      Object.keys(resolution).length === 1 &&
      typeof integrity === 'string' &&
      /^sha512-[A-Za-z0-9+/]{86}==$/.test(integrity)
      ? packageName
      : undefined;
  };
}

export function repositoryImports(
  repoRoot: string,
  {
    dependencyRoot,
    createResolver = createTypeScriptImportResolver,
  }: {
    readonly dependencyRoot?: string | undefined;
    readonly createResolver?: CreateImportResolver | undefined;
  } = {},
) {
  const resolver = createResolver({
    repoRoot,
    dependencyRoot,
    lockedExternalPackage: externalNamespaceLookup(repoRoot),
  });
  return (file: string, runtimeOnly = false) => {
    const files = new Set<string>();
    let uncertain = false;
    for (const edge of resolver.resolve(file)) {
      if (edge.kind === 'path-literal' || (runtimeOnly && edge.typeOnly)) continue;
      if (edge.kind === 'repository') files.add(edge.resolvedFile);
      if ('reExportChain' in edge) {
        for (const dependency of edge.reExportChain ?? []) files.add(dependency);
      }
      if (edge.kind !== 'repository' && edge.kind !== 'external') uncertain = true;
    }
    return { files: [...files], uncertain };
  };
}

export function moneyPathTouches({
  cwd,
  changedFiles,
  dependencyRoot,
}: {
  readonly cwd: string;
  readonly changedFiles: readonly string[];
  readonly dependencyRoot?: string | undefined;
}): ModuleTouch[] {
  const importsOf = repositoryImports(cwd, { dependencyRoot });
  let uncertain = false;
  const touches = reviewedModuleTouches({
    changedFiles,
    modules: markedModules(readModules(cwd)),
    trackedFiles: git(cwd, 'ls-files', '-z').split('\0').filter(Boolean),
    importsOf: (file) => {
      const imports = importsOf(file);
      uncertain ||= imports.uncertain;
      return imports.files;
    },
  });
  if (!touches.length && uncertain)
    throw new MoneyPathError('A protected dependency could not be classified');
  return touches;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
  });
}

function commitOf(cwd: string, revision: string): string {
  try {
    return git(cwd, 'rev-parse', '--verify', '--end-of-options', `${revision}^{commit}`).trim();
  } catch {
    throw new MoneyPathError(`${revision}: not a commit in this clone; fetch it first`);
  }
}

export function changedFilesBetween({
  cwd,
  base,
  head,
}: {
  readonly cwd: string;
  readonly base: string;
  readonly head: string;
}): string[] {
  const mergeBases = git(cwd, 'merge-base', '--all', base, head).trim().split('\n');
  const [mergeBase] = mergeBases;
  if (mergeBases.length !== 1 || mergeBase === undefined || mergeBase === '')
    throw new MoneyPathError(`${base} and ${head} need exactly one merge base`);
  return git(cwd, 'diff', '--no-renames', '--name-only', '-z', `${mergeBase}..${head}`, '--')
    .split('\0')
    .filter(Boolean);
}

export function checkMoneyPath({
  cwd,
  base,
  head = 'HEAD',
}: {
  readonly cwd: string;
  readonly base: string | undefined;
  readonly head?: string | undefined;
}): ModuleTouch[] {
  if (typeof base !== 'string' || base === '')
    throw new MoneyPathError('usage: pnpm money-path <base> [head]');
  const baseCommit = commitOf(cwd, base);
  const headCommit = commitOf(cwd, head);
  if (git(cwd, 'rev-parse', 'HEAD').trim() !== headCommit)
    throw new MoneyPathError(`check out ${headCommit} first; imports are read from the checkout`);
  if (git(cwd, 'status', '--porcelain=v1', '--untracked-files=no'))
    throw new MoneyPathError(
      'commit or stash tracked changes first; imports are read from the checkout',
    );
  return moneyPathTouches({
    cwd,
    changedFiles: changedFilesBetween({ cwd, base: baseCommit, head: headCommit }),
  });
}

export function formatTouches(touches: readonly ModuleTouch[]): string {
  if (touches.length === 0) return 'money path: no\n';
  const lines = touches.map(
    ({ module, kinds, file, importedBy }) =>
      `${module} (${kinds.join(', ')}): ${file}${importedBy !== null && importedBy !== '' ? `, imported by ${importedBy}` : ''}`,
  );
  return `money path: yes\n${lines.join('\n')}\n`;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [base, head, ...extra] = process.argv.slice(2);
  try {
    if (extra.length > 0) throw new MoneyPathError('usage: pnpm money-path <base> [head]');
    const touches = checkMoneyPath({ cwd: process.cwd(), base, head });
    process.stdout.write(formatTouches(touches));
    process.exitCode = touches.length > 0 ? 0 : 1;
  } catch (error) {
    process.stderr.write(
      `money path: error: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 2;
  }
}
