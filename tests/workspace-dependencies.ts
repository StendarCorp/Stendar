import { existsSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import ts from 'typescript';
import { isRecord, workspaceManifests } from '../scripts/ci/repository-facts.ts';

const rootPackage = '.';
const turboOrders = ['dependencies', 'devDependencies', 'optionalDependencies'] as const;
const typecheckSettings = ['tests/tsconfig.json', 'tsconfig.json'] as const;
const scriptFile = /\.[cm]?[jt]sx?$/u;
const declarationFile = /\.d\.[cm]?ts$/u;
const separatelyInstalled = /^(?:archive|\.agents|\.claude)\//u;
const packageOfSpecifier = /^(?:@[^/]+\/)?[^/]+/u;
const pathSpecifier = /^[./#]/u;

export interface UndeclaredRead {
  readonly manifest: string;
  readonly reader: string;
  readonly output: string;
  readonly chain: readonly string[];
}

export interface WorkspaceReads {
  readonly filesRead: ReadonlyMap<string, number>;
  readonly undeclared: readonly UndeclaredRead[];
}

const outputFolders = (root: string): ReadonlySet<string> => {
  const turbo: unknown = JSON.parse(readFileSync(join(root, 'turbo.json'), 'utf8'));
  const tasks = isRecord(turbo) && isRecord(turbo.tasks) ? Object.entries(turbo.tasks) : [];
  const folders = tasks.flatMap(([name, task]) =>
    /(?:^|#)build$/u.test(name) && isRecord(task) && Array.isArray(task.outputs)
      ? task.outputs.map((output: unknown) => String(output).replace(/\/\*\*$/u, ''))
      : [],
  );
  if (folders.length === 0) throw new Error('turbo.json names no build output');
  return new Set(folders);
};

const readSettings = (root: string, path: string): ts.CompilerOptions => {
  const file = typecheckSettings
    .map((name) => posix.join(path, name))
    .find((name) => existsSync(join(root, name)));
  if (file === undefined)
    throw new Error(`${path} has scripts and no ${typecheckSettings.join(' or ')}`);
  const refuse = (diagnostics: readonly ts.Diagnostic[]): never => {
    throw new Error(
      `${file} cannot be read: ${diagnostics.map(({ messageText }) => ts.flattenDiagnosticMessageText(messageText, ' ')).join(' ')}`,
    );
  };
  const read = ts.readConfigFile(join(root, file), ts.sys.readFile);
  if (read.error !== undefined) return refuse([read.error]);
  const parsed = ts.parseJsonConfigFileContent(
    read.config,
    ts.sys,
    join(root, posix.dirname(file)),
    {},
    join(root, file),
  );
  if (parsed.errors.length > 0) return refuse(parsed.errors);
  return parsed.options;
};

const importedModules = (file: string, text: string): ReadonlySet<string> => {
  const modules = new Set<string>();
  const add = (node: ts.Node | undefined) => {
    if (node !== undefined && ts.isStringLiteralLike(node)) modules.add(node.text);
  };
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) add(node.moduleSpecifier);
    else if (ts.isExternalModuleReference(node)) add(node.expression);
    else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument))
      add(node.argument.literal);
    else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === 'require'))
    )
      add(node.arguments[0]);
    ts.forEachChild(node, visit);
  };
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
  visit(source);
  for (const { fileName } of source.typeReferenceDirectives) modules.add(fileName);
  for (const { fileName } of source.referencedFiles) modules.add(`./${fileName}`);
  return modules;
};

export const readWorkspaceDependencies = (
  root: string,
  trackedFiles: readonly string[],
): WorkspaceReads => {
  const manifests = workspaceManifests(root);
  const outputs = outputFolders(root);
  const pathOf = new Map([...manifests].map(([path, { name }]) => [name, path]));
  const modulesOf = new Map<string, ReadonlySet<string>>();

  const packageOf = (file: string): string => {
    for (let path = posix.dirname(file); path !== rootPackage; path = posix.dirname(path)) {
      if (manifests.has(path)) return path;
    }
    return rootPackage;
  };
  const inRepository = (file: string): string | undefined => {
    const path = posix.relative(root, file);
    return path.startsWith('..') || path.includes('node_modules/') ? undefined : path;
  };
  const outputOwner = (file: string): string | undefined => {
    const path = inRepository(file);
    if (path === undefined) return undefined;
    const owner = packageOf(path);
    const [folder] = posix.relative(owner, path).split('/');
    return folder !== undefined && outputs.has(folder) ? owner : undefined;
  };
  const hostWithEveryOutput: ts.ModuleResolutionHost = {
    ...ts.sys,
    fileExists: (file) =>
      outputOwner(file) === undefined ? ts.sys.fileExists(file) : declarationFile.test(file),
    directoryExists: (directory) =>
      outputOwner(directory) !== undefined || ts.sys.directoryExists(directory),
  };
  const builtBefore = (reader: string): Set<string> => {
    const built = new Set([reader]);
    for (const path of built) {
      for (const section of turboOrders) {
        const declared = manifests.get(path)?.[section];
        for (const name of isRecord(declared) ? Object.keys(declared) : []) {
          const dependency = pathOf.get(name);
          if (dependency !== undefined) built.add(dependency);
        }
      }
    }
    return built;
  };
  const modulesIn = (file: string): ReadonlySet<string> => {
    const known = modulesOf.get(file);
    if (known !== undefined) return known;
    const modules = importedModules(file, readFileSync(join(root, file), 'utf8'));
    modulesOf.set(file, modules);
    return modules;
  };

  const scripts = Map.groupBy(
    trackedFiles.filter((file) => scriptFile.test(file) && !separatelyInstalled.test(file)),
    packageOf,
  );
  const filesRead = new Map<string, number>();
  const undeclared = [...manifests].flatMap(([path, { name: reader }]): UndeclaredRead[] => {
    const files = scripts.get(path) ?? [];
    const importedFrom = new Map<string, string | undefined>(
      files.map((file) => [file, undefined]),
    );
    const options = files.length === 0 ? {} : readSettings(root, path);
    const cache = ts.createModuleResolutionCache(root, (file) => file, options);
    const built = builtBefore(path);
    const reads: UndeclaredRead[] = [];
    for (const [file] of importedFrom) {
      for (const specifier of modulesIn(file)) {
        const named = pathOf.get(packageOfSpecifier.exec(specifier)?.[0] ?? '');
        const target =
          named === undefined
            ? ts.resolveModuleName(specifier, join(root, file), options, hostWithEveryOutput, cache)
                .resolvedModule?.resolvedFileName
            : undefined;
        const output = named ?? (target === undefined ? undefined : outputOwner(target));
        const source = target === undefined ? undefined : inRepository(target);
        if (output !== undefined) {
          if (built.has(output)) continue;
          built.add(output);
          const chain = [file];
          for (let from = importedFrom.get(file); from !== undefined; from = importedFrom.get(from))
            chain.unshift(from);
          reads.push({
            manifest: posix.join(path, 'package.json'),
            reader,
            output: manifests.get(output)?.name ?? output,
            chain,
          });
        } else if (source !== undefined) {
          if (scriptFile.test(source) && !importedFrom.has(source)) importedFrom.set(source, file);
        } else if (
          target === undefined &&
          pathSpecifier.test(specifier) &&
          !existsSync(join(root, posix.dirname(file), specifier.replace(/\?.*$/u, '')))
        ) {
          throw new Error(`${file} imports ${specifier}, which is not found for ${reader}`);
        }
      }
    }
    filesRead.set(path, importedFrom.size);
    return reads;
  });
  return { filesRead, undeclared };
};

export const describeUndeclaredRead = ({
  manifest,
  reader,
  output,
  chain,
}: UndeclaredRead): string =>
  [
    `${manifest}: ${reader} reads the built output of ${output} without declaring it, so Turbo can check or test ${reader} before ${output} is built.`,
    ...chain.map((file, depth) => `${'  '.repeat(depth + 1)}${file}`),
    `${'  '.repeat(chain.length + 1)}${output}`,
    `Add '${output}': 'workspace:*' to devDependencies in ${manifest}, or to dependencies when its shipped source needs it, and update the lockfile with pnpm install. When no file of ${reader} imports it, also list it in ignoreDependencies for that workspace in the knip block of the root package.json. Or remove an import from the chain.`,
  ].join('\n');
