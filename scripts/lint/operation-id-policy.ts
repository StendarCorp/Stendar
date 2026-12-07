import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  enumerateWorkspacePackages,
  parseWorkspaceGlobs,
} from '../open-source/check-readiness-classifications.ts';
import type { Node, Plugin } from './plugin-api.ts';

const workspaceRoot = resolve(import.meta.dirname, '../..');

export const excludedWorkspaceRoots: ReadonlySet<string> = new Set([
  'interfaces',
  'apps',
  'tooling',
  'docs',
]);

const excludedByName = (path: string): boolean =>
  excludedWorkspaceRoots.has(path.split('/')[0] ?? path);

const workspaceYaml = (root: string): string =>
  readFileSync(join(root, 'pnpm-workspace.yaml'), 'utf8');

export const operationIdSources = (
  root: string = workspaceRoot,
): { readonly scanned: readonly string[]; readonly excluded: readonly string[] } => {
  const globs = parseWorkspaceGlobs(workspaceYaml(root));
  return {
    scanned: globs.filter((glob) => !excludedByName(glob)),
    excluded: globs.filter(excludedByName),
  };
};

const skippedDirectories: ReadonlySet<string> = new Set(['node_modules', 'dist', 'tests']);

const dottedIdentifier =
  /^[a-z][a-z0-9]*(?:[.-][a-z][a-z0-9]*)*\.[a-z][a-z0-9]*(?:[.-][a-z][a-z0-9]*)*$/u;

const namedConstant = /\bconst\s+([A-Za-z_$][\w$]*)\s*=\s*(['"])([^'"\\\n]+)\2/gu;

const operationConstantName = /(?:_OPERATION|_METHOD|Operation|OperationId)$/u;

const operationIdField =
  /\boperationId\s*:\s*(?:OperationIdSchema\.parse\(\s*)?(['"])([^'"\\\n]+)\1/gu;

const typeScriptFiles = (directory: string): readonly string[] =>
  readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      return skippedDirectories.has(entry.name) ? [] : typeScriptFiles(path);
    }
    return entry.isFile() && entry.name.endsWith('.ts') ? [path] : [];
  });

const definedIn = (source: string): readonly string[] => [
  ...Array.from(source.matchAll(namedConstant))
    .filter((match) => operationConstantName.test(match[1] ?? ''))
    .map((match) => match[3] ?? ''),
  ...Array.from(source.matchAll(operationIdField), (match) => match[2] ?? ''),
];

export const definedOperationIdentifiers = (root: string = workspaceRoot): ReadonlySet<string> =>
  new Set(
    enumerateWorkspacePackages(root, workspaceYaml(root))
      .filter((workspacePackage) => !excludedByName(workspacePackage))
      .flatMap((workspacePackage) => typeScriptFiles(join(root, workspacePackage)))
      .flatMap((path) => definedIn(readFileSync(path, 'utf8')))
      .filter((value) => dottedIdentifier.test(value)),
  );

let operationIdentifiers: ReadonlySet<string> | undefined;

const definedOperation = (value: unknown): value is string => {
  if (typeof value !== 'string' || !dottedIdentifier.test(value)) return false;
  operationIdentifiers ??= definedOperationIdentifiers();
  return operationIdentifiers.has(value);
};

const plugin: Plugin = {
  meta: { name: 'operation-id-policy' },
  rules: {
    'one-writer': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          repeated:
            "'{{value}}' repeats an operation ID or ceremony method that a workspace package defines, so this module holds a second copy that can drift from the daemon's. Import the owner's exported constant for it, and export one from the owner where none exists yet. A suppression comment is not the fix.",
        },
      },
      create(context) {
        const report = (node: Node, value: unknown) => {
          if (definedOperation(value)) {
            context.report({ node, messageId: 'repeated', data: { value } });
          }
        };
        return {
          Literal(node) {
            report(node, node.value);
          },
          TemplateLiteral(node) {
            if (node.expressions.length === 0) report(node, node.quasis[0]?.value.cooked);
          },
        };
      },
    },
  },
};

export default plugin;
