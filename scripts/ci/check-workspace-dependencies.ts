import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join, posix } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import { gitTrackedFiles } from '../open-source/check-readiness-classifications.ts';
import { isRecord, workspaceManifests } from './repository-facts.ts';

const rootPackage = '.';
const turboOrders = ['dependencies', 'devDependencies', 'optionalDependencies'] as const;
const sourceFile = /\.[cm]?tsx?$/u;
const separatelyInstalled = /^(?:archive|\.agents|\.claude)\//u;
const packageOfSpecifier = /^(?:@[^/]+\/)?[^/]+/u;
const sourceExtensions: Readonly<Record<string, readonly string[]>> = {
  '.js': ['.ts', '.tsx'],
  '.mjs': ['.mts'],
  '.cjs': ['.cts'],
};

interface UndeclaredRead {
  readonly manifest: string;
  readonly reader: string;
  readonly output: string;
  readonly chain: readonly string[];
}

function undeclaredWorkspaceReads(root: string): readonly UndeclaredRead[] {
  const tracked = gitTrackedFiles(root);
  if (tracked === null) throw new Error(`git ls-files could not list the files of ${root}`);
  const manifests = workspaceManifests(root);
  const nameAt = new Map([...manifests].map(([path, manifest]) => [path, manifest.name]));
  const declaredBy = new Map(
    [...manifests.values()].map((manifest) => [
      manifest.name,
      turboOrders.flatMap((section) =>
        isRecord(manifest[section]) ? Object.keys(manifest[section]) : [],
      ),
    ]),
  );

  const packageOf = (file: string): string => {
    for (let path = posix.dirname(file); path !== rootPackage; path = posix.dirname(path)) {
      if (nameAt.has(path)) return path;
    }
    return rootPackage;
  };

  const builtBefore = (name: string): ReadonlySet<string> => {
    const reached = new Set([name]);
    for (const each of reached) {
      for (const dependency of declaredBy.get(each) ?? []) reached.add(dependency);
    }
    return reached;
  };

  const sourceOf = (target: string): string | undefined => {
    const extension = posix.extname(target);
    const stem = target.slice(0, target.length - extension.length);
    return [target, ...(sourceExtensions[extension] ?? []).map((each) => `${stem}${each}`)].find(
      (path) => sourceFile.test(path) && existsSync(join(root, path)),
    );
  };

  const importsOf = new Map<string, { sources: string[]; packages: string[] }>();
  const readImports = (file: string) => {
    const known = importsOf.get(file);
    if (known !== undefined) return known;
    const sources: string[] = [];
    const packages: string[] = [];
    const text = readFileSync(join(root, file), 'utf8');
    for (const { fileName } of ts.preProcessFile(text, true, true).importedFiles) {
      if (fileName.startsWith('.')) {
        const target = posix.join(posix.dirname(file), fileName);
        const owner = packageOf(target);
        const source = sourceOf(target);
        if (target.startsWith(`${owner}/dist/`)) packages.push(nameAt.get(owner) ?? owner);
        else if (source !== undefined) sources.push(source);
      } else {
        const name = packageOfSpecifier.exec(fileName)?.[0];
        if (name !== undefined && declaredBy.has(name)) packages.push(name);
      }
    }
    const imports = { sources, packages };
    importsOf.set(file, imports);
    return imports;
  };

  const filesOf = Map.groupBy(
    tracked.filter((file) => sourceFile.test(file) && !separatelyInstalled.test(file)),
    packageOf,
  );
  return [...filesOf].flatMap(([path, files]) => {
    const reader = nameAt.get(path) ?? path;
    const ordered = new Set(builtBefore(reader));
    const importedFrom = new Map<string, string | undefined>(
      files.map((file) => [file, undefined]),
    );
    const undeclared: UndeclaredRead[] = [];
    for (const [file] of importedFrom) {
      const { sources, packages } = readImports(file);
      for (const source of sources) if (!importedFrom.has(source)) importedFrom.set(source, file);
      for (const output of packages) {
        if (ordered.has(output)) continue;
        ordered.add(output);
        const chain = [file];
        for (let from = importedFrom.get(file); from !== undefined; from = importedFrom.get(from))
          chain.unshift(from);
        undeclared.push({ manifest: posix.join(path, 'package.json'), reader, output, chain });
      }
    }
    return undeclared;
  });
}

const problem = ({ manifest, reader, output, chain }: UndeclaredRead): string =>
  [
    `${manifest}: ${reader} reads the built output of ${output} without declaring it, so Turbo can check or test ${reader} before ${output} is built.`,
    ...chain.map((file, depth) => `${'  '.repeat(depth + 1)}${file}`),
    `${'  '.repeat(chain.length + 1)}${output}`,
    `Add '${output}': 'workspace:*' to devDependencies in ${manifest}, or to dependencies when its shipped source needs it, and update the lockfile with pnpm install. When no file of ${reader} imports it, also list it in ignoreDependencies for that workspace in the knip block of the root package.json. Or remove an import from the chain.`,
  ].join('\n');

if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
) {
  const undeclared = undeclaredWorkspaceReads(process.cwd());
  if (undeclared.length > 0) {
    process.stderr.write(`${undeclared.map(problem).join('\n\n')}\n`);
    process.exitCode = 1;
  } else {
    process.stdout.write(
      'Every workspace package declares each package whose built output it reads.\n',
    );
  }
}
