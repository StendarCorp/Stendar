import { existsSync, readFileSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { dirname, join, relative, resolve, sep } from 'node:path';

import type { Node, Plugin } from './plugin-api.ts';

const repositoryRoot = resolve(import.meta.dirname, '../..');
const shippedSourceDirectory = 'src';
const runTimeFields = ['dependencies', 'peerDependencies', 'optionalDependencies'] as const;
const schemePrefix = /^[a-z][\d+.a-z-]*:/u;

interface PackageManifest {
  readonly directory: string;
  readonly manifestPath: string;
  readonly name: string | undefined;
  readonly runTime: ReadonlySet<string>;
  readonly development: ReadonlySet<string>;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function declaredNames(manifest: Readonly<Record<string, unknown>>, field: string): string[] {
  const declared = manifest[field];
  return isRecord(declared) ? Object.keys(declared) : [];
}

function readManifest(directory: string, manifestPath: string): PackageManifest {
  const parsed: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'));
  if (!isRecord(parsed)) throw new Error(`${manifestPath} does not hold a JSON object`);
  return {
    directory,
    manifestPath,
    name: typeof parsed.name === 'string' ? parsed.name : undefined,
    runTime: new Set(runTimeFields.flatMap((field) => declaredNames(parsed, field))),
    development: new Set(declaredNames(parsed, 'devDependencies')),
  };
}

const manifests = new Map<string, PackageManifest | undefined>();

function owningManifest(directory: string): PackageManifest | undefined {
  if (manifests.has(directory)) return manifests.get(directory);
  const manifestPath = join(directory, 'package.json');
  const parent = dirname(directory);
  let owner: PackageManifest | undefined;
  if (existsSync(manifestPath)) owner = readManifest(directory, manifestPath);
  else if (directory !== repositoryRoot && parent !== directory) owner = owningManifest(parent);
  manifests.set(directory, owner);
  return owner;
}

function packageName(specifier: string): string | undefined {
  if (specifier.startsWith('.') || specifier.startsWith('/') || specifier.startsWith('#'))
    return undefined;
  if (schemePrefix.test(specifier) || isBuiltin(specifier)) return undefined;
  const [first, second] = specifier.split('/');
  if (first === undefined) return undefined;
  return first.startsWith('@') && second !== undefined ? `${first}/${second}` : first;
}

function typesPackage(name: string): string {
  return name.startsWith('@') ? `@types/${name.slice(1).replace('/', '__')}` : `@types/${name}`;
}

function shipped(manifest: PackageManifest, filename: string): boolean {
  const [top] = relative(manifest.directory, filename).split(sep);
  return top === shippedSourceDirectory;
}

function repositoryPath(path: string): string {
  return relative(repositoryRoot, path).split(sep).join('/');
}

const plugin: Plugin = {
  meta: { name: 'dependency-policy' },
  rules: {
    'declared-import': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          undeclared:
            "{{file}} imports '{{name}}', which {{manifest}} does not declare. In the workspace the import resolves through a package that declares it higher up, but a packed or deployed install holds only the package's declared dependencies, so the import fails there. Add '{{name}}' to dependencies in {{manifest}} (with 'workspace:*' for a workspace package) and update the lockfile with pnpm install, or remove the import.",
          development:
            "{{file}} ships in its package and loads '{{name}}' at run time, but {{manifest}} lists it only in devDependencies, which a packed or deployed install leaves out. Move '{{name}}' to dependencies in {{manifest}} and update the lockfile with pnpm install, or, when the file uses only its types, make the import type-only with 'import type'.",
        },
      },
      create(context) {
        const manifest = owningManifest(dirname(context.filename));
        if (manifest === undefined) return {};
        const isShipped = shipped(manifest, context.filename);
        const check = (source: Node | null | undefined, typeOnly: boolean) => {
          if (source?.type !== 'Literal' || typeof source.value !== 'string') return;
          const name = packageName(source.value);
          if (name === undefined || name === manifest.name || manifest.runTime.has(name)) return;
          const inDevelopment =
            manifest.development.has(name) ||
            (typeOnly && manifest.development.has(typesPackage(name)));
          if (inDevelopment && (typeOnly || !isShipped)) return;
          context.report({
            node: source,
            messageId: inDevelopment ? 'development' : 'undeclared',
            data: {
              file: repositoryPath(context.filename),
              name,
              manifest: repositoryPath(manifest.manifestPath),
            },
          });
        };
        return {
          ImportDeclaration(node) {
            check(node.source, node.importKind === 'type');
          },
          ExportNamedDeclaration(node) {
            check(node.source, node.exportKind === 'type');
          },
          ExportAllDeclaration(node) {
            check(node.source, node.exportKind === 'type');
          },
          ImportExpression(node) {
            check(node.source, false);
          },
        };
      },
    },
  },
};

export default plugin;
