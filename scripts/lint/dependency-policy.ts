import { existsSync, readFileSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { dirname, join, relative, resolve, sep } from 'node:path';

import type { Node, NodeOf, Plugin, SourceCode } from './plugin-api.ts';
import {
  boundTo,
  globalIdentifier,
  memberName,
  moduleName,
  namedCall,
  unwrapped,
} from './scope-binding.ts';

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

function packageName({ text, complete }: Specifier): string | undefined {
  if (text.startsWith('.') || text.startsWith('/') || text.startsWith('#')) return undefined;
  if (schemePrefix.test(text) || (complete && isBuiltin(text))) return undefined;
  const segments = text.split('/');
  const length = text.startsWith('@') ? 2 : 1;
  if (segments.length < length || (!complete && segments.length <= length)) return undefined;
  const name = segments.slice(0, length).join('/');
  return name.length === 0 || isBuiltin(name) ? undefined : name;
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

function anchoredHere(node: Node | null | undefined, sourceCode: SourceCode): boolean {
  if (importMetaMember(node, 'url', sourceCode) || importMetaMember(node, 'filename', sourceCode))
    return true;
  const converted = namedCall(node, 'fileURLToPath', sourceCode);
  return converted !== undefined && importMetaMember(converted.arguments[0], 'url', sourceCode);
}

function ownRequireMaker(node: Node | null | undefined, sourceCode: SourceCode): boolean {
  const made = namedCall(node, 'createRequire', sourceCode);
  return made !== undefined && anchoredHere(made.arguments[0], sourceCode);
}

function ownRequire(node: Node | null | undefined, sourceCode: SourceCode): boolean {
  const current = unwrapped(node);
  if (ownRequireMaker(current, sourceCode)) return true;
  if (current?.type !== 'Identifier') return false;
  return (
    globalIdentifier(current, ['require'], sourceCode) ||
    boundTo(current, sourceCode, (value) => ownRequireMaker(value, sourceCode))
  );
}

function ownResolve(node: Node | null | undefined, sourceCode: SourceCode): boolean {
  const current = unwrapped(node);
  if (current?.type !== 'MemberExpression' || memberName(current, sourceCode) !== 'resolve')
    return false;
  return (
    ownRequire(current.object, sourceCode) || unwrapped(current.object)?.type === 'MetaProperty'
  );
}

function loadsFromThisFile(node: NodeOf<'CallExpression'>, sourceCode: SourceCode): boolean {
  const callee = unwrapped(node.callee);
  if (ownRequire(callee, sourceCode) || ownResolve(callee, sourceCode)) return true;
  return (
    callee?.type === 'Identifier' &&
    boundTo(callee, sourceCode, (value) => ownResolve(value, sourceCode))
  );
}

interface Specifier {
  readonly text: string;
  readonly complete: boolean;
}

function specifierOf(node: Node | null | undefined, sourceCode: SourceCode): Specifier | undefined {
  const whole = moduleName(node, sourceCode);
  if (typeof whole === 'string') return { text: whole, complete: true };
  const current = unwrapped(node);
  if (current?.type === 'TemplateLiteral') {
    const head = current.quasis[0]?.value.cooked;
    return typeof head === 'string' ? { text: head, complete: false } : undefined;
  }
  if (current?.type === 'BinaryExpression' && current.operator === '+') {
    const left = specifierOf(current.left, sourceCode);
    return left === undefined ? undefined : { text: left.text, complete: false };
  }
  return undefined;
}

function repositoryPath(path: string): string {
  return relative(repositoryRoot, path).split(sep).join('/');
}

const loaderGlobals = ['require', 'module', 'process', 'globalThis', 'global'] as const;

const plugin: Plugin = {
  meta: { name: 'dependency-policy' },
  rules: {
    'static-imports-only': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          loader:
            'Found {{what}}, which can load a module that the import list of this file does not show. The lint configuration limits what this file may import, so load every module with a static import at the top.',
        },
      },
      create(context) {
        const report = (node: Node, what: string): void => {
          context.report({ node, messageId: 'loader', data: { what } });
        };
        return {
          ImportExpression(node) {
            report(node, 'a dynamic import');
          },
          TSImportEqualsDeclaration(node) {
            if (node.moduleReference.type === 'TSExternalModuleReference')
              report(node, 'an import that requires a module');
          },
          Identifier(node) {
            if (
              node.name === 'createRequire' ||
              globalIdentifier(node, loaderGlobals, context.sourceCode)
            )
              report(node, `a use of ${node.name}`);
          },
        };
      },
    },
    'declared-import': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          undeclared:
            "{{file}} ships in its package and imports '{{name}}', which {{manifest}} does not declare. Here the import resolves only because another manifest declares it where Node finds it from this package, so it breaks as soon as that package drops it, and Turbo orders each build from the declared graph, so an undeclared workspace package can build after the package that imports it. Add '{{name}}' to dependencies in {{manifest}} (with 'workspace:*' for a workspace package) and update the lockfile with pnpm install, or remove the import.",
          undeclaredDevelopment:
            "{{file}} imports '{{name}}', which {{manifest}} does not declare. It resolves only through a package that declares it higher up in the workspace, so it breaks when that package drops it or when this package installs on its own. Add '{{name}}' to devDependencies in {{manifest}} (with 'workspace:*' for a workspace package) and update the lockfile with pnpm install, or remove the import.",
          development:
            "{{file}} ships in its package and loads '{{name}}' at run time, but {{manifest}} lists it only in devDependencies. The release bundles every module its shipped code reaches, and its third-party notices cover the production dependencies of the lockfile, so the release build fails on a development dependency it bundled without a recorded licence. Move '{{name}}' to dependencies in {{manifest}} and update the lockfile with pnpm install, or, when the file uses only its types, make the import or re-export type-only with 'import type' or 'export type'.",
        },
      },
      create(context) {
        const manifest = owningManifest(dirname(context.filename));
        if (manifest === undefined) return {};
        const sourceCode = context.sourceCode;
        const isShipped = shipped(manifest, context.filename);
        const check = (source: Node | null | undefined, typeOnly: boolean) => {
          const specifier = specifierOf(source, sourceCode);
          if (source === null || source === undefined || specifier === undefined) return;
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
