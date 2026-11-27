import { existsSync, readFileSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { dirname, join, relative, resolve, sep } from 'node:path';

import type { Node, NodeOf, Plugin, SourceCode } from './plugin-api.ts';
import { binding, globalIdentifier, memberName, staticString, unwrapped } from './scope-binding.ts';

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

function importMetaMember(node: Node | null | undefined, name: string, sourceCode: SourceCode) {
  const current = unwrapped(node);
  return (
    current?.type === 'MemberExpression' &&
    current.object.type === 'MetaProperty' &&
    memberName(current, sourceCode) === name
  );
}

function ownRequireMaker(node: Node | null | undefined, sourceCode: SourceCode): boolean {
  const current = unwrapped(node);
  if (current?.type !== 'CallExpression') return false;
  const callee = unwrapped(current.callee);
  const named =
    (callee?.type === 'Identifier' && callee.name === 'createRequire') ||
    (callee?.type === 'MemberExpression' && memberName(callee, sourceCode) === 'createRequire');
  const [anchor] = current.arguments;
  return (
    named &&
    (importMetaMember(anchor, 'url', sourceCode) ||
      importMetaMember(anchor, 'filename', sourceCode))
  );
}

function ownRequire(node: Node | null | undefined, sourceCode: SourceCode): boolean {
  const current = unwrapped(node);
  if (ownRequireMaker(current, sourceCode)) return true;
  if (current?.type !== 'Identifier') return false;
  if (globalIdentifier(current, ['require'], sourceCode)) return true;
  const definition = binding(current, sourceCode)?.defs[0];
  return (
    definition?.type === 'Variable' &&
    definition.node.type === 'VariableDeclarator' &&
    ownRequireMaker(definition.node.init, sourceCode)
  );
}

function loadsFromThisFile(node: NodeOf<'CallExpression'>, sourceCode: SourceCode): boolean {
  const callee = unwrapped(node.callee);
  if (ownRequire(callee, sourceCode)) return true;
  return (
    callee?.type === 'MemberExpression' &&
    memberName(callee, sourceCode) === 'resolve' &&
    (ownRequire(callee.object, sourceCode) || unwrapped(callee.object)?.type === 'MetaProperty')
  );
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
            "{{file}} ships in its package and imports '{{name}}', which {{manifest}} does not declare. In the workspace the import resolves through a package that declares it higher up, but a packed or deployed install holds only the package's declared dependencies, so the import fails there. Add '{{name}}' to dependencies in {{manifest}} (with 'workspace:*' for a workspace package) and update the lockfile with pnpm install, or remove the import.",
          undeclaredDevelopment:
            "{{file}} imports '{{name}}', which {{manifest}} does not declare. It resolves only through a package that declares it higher up in the workspace, so it breaks when that package drops it or when this package installs on its own. Add '{{name}}' to devDependencies in {{manifest}} (with 'workspace:*' for a workspace package) and update the lockfile with pnpm install, or remove the import.",
          development:
            "{{file}} ships in its package and loads '{{name}}' at run time, but {{manifest}} lists it only in devDependencies, which a packed or deployed install leaves out. Move '{{name}}' to dependencies in {{manifest}} and update the lockfile with pnpm install, or, when the file uses only its types, make the import or re-export type-only with 'import type' or 'export type'.",
        },
      },
      create(context) {
        const manifest = owningManifest(dirname(context.filename));
        if (manifest === undefined) return {};
        const sourceCode = context.sourceCode;
        const isShipped = shipped(manifest, context.filename);
        const check = (source: Node | null | undefined, typeOnly: boolean) => {
          const specifier = staticString(source, sourceCode);
          if (source === null || source === undefined || typeof specifier !== 'string') return;
          const name = packageName(specifier);
          if (name === undefined || name === manifest.name || manifest.runTime.has(name)) return;
          const inDevelopment =
            manifest.development.has(name) ||
            (typeOnly && manifest.development.has(typesPackage(name)));
          if (inDevelopment && (typeOnly || !isShipped)) return;
          context.report({
            node: source,
            messageId: inDevelopment
              ? 'development'
              : isShipped
                ? 'undeclared'
                : 'undeclaredDevelopment',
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
          CallExpression(node) {
            if (loadsFromThisFile(node, sourceCode)) check(node.arguments[0], false);
          },
        };
      },
    },
  },
};

export default plugin;
