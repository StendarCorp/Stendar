import { existsSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { deriveWorkspacePackages } from '../ci/repository-facts.ts';
import type { Node, NodeOf, Plugin, SourceCode } from './plugin-api.ts';
import {
  binding,
  boundTo,
  memberName,
  moduleName,
  specifierName,
  staticString,
  unwrapped,
} from './scope-binding.ts';

const repositoryRoot = resolve(import.meta.dirname, '../..');
const childProcessModules: ReadonlySet<unknown> = new Set(['child_process', 'node:child_process']);
const launchers: ReadonlySet<unknown> = new Set(['spawn', 'spawnSync', 'execFile', 'execFileSync']);
const shimExtension = /\.(?:cmd|ps1|exe)$/iu;
const binPath = /(?:^|[\\/])node_modules[\\/]\.bin(?:[\\/]|$)/u;

const readPackageBins = (): ReadonlySet<string> => {
  const rootBins = join(repositoryRoot, 'node_modules', '.bin');
  if (!existsSync(rootBins))
    throw new Error(
      'launch-policy reads the package commands from node_modules/.bin, which is missing; run pnpm install --frozen-lockfile first',
    );
  const directories = [
    rootBins,
    ...deriveWorkspacePackages(repositoryRoot).map((workspacePackage) =>
      join(repositoryRoot, workspacePackage.path, 'node_modules', '.bin'),
    ),
  ].filter((directory) => existsSync(directory));
  return new Set(
    directories.flatMap((directory) =>
      readdirSync(directory).map((name) => name.replace(shimExtension, '')),
    ),
  );
};

let packageBins: ReadonlySet<string> | undefined;

const childProcessImport = (
  callee: NodeOf<'Identifier'>,
  sourceCode: SourceCode,
): string | undefined => {
  const definition = binding(callee, sourceCode)?.defs[0];
  return definition?.type === 'ImportBinding' &&
    definition.node.type === 'ImportSpecifier' &&
    definition.parent?.type === 'ImportDeclaration' &&
    childProcessModules.has(definition.parent.source.value)
    ? specifierName(definition.node.imported)
    : undefined;
};

const childProcessRequire = (node: Node | null | undefined, sourceCode: SourceCode): boolean => {
  const current = unwrapped(node);
  return (
    current?.type === 'CallExpression' &&
    current.callee.type === 'Identifier' &&
    current.callee.name === 'require' &&
    childProcessModules.has(moduleName(current.arguments[0], sourceCode))
  );
};

const childProcessObject = (node: Node, sourceCode: SourceCode): boolean => {
  const current = unwrapped(node);
  if (childProcessRequire(current, sourceCode)) return true;
  if (current?.type !== 'Identifier') return false;
  const definition = binding(current, sourceCode)?.defs[0];
  if (
    definition?.type === 'ImportBinding' &&
    definition.node.type !== 'ImportSpecifier' &&
    definition.parent?.type === 'ImportDeclaration'
  )
    return childProcessModules.has(definition.parent.source.value);
  return boundTo(current, sourceCode, (value) => childProcessRequire(value, sourceCode));
};

const launchesProcess = (node: Node, sourceCode: SourceCode): boolean => {
  const callee = unwrapped(node);
  if (callee?.type === 'Identifier') return launchers.has(childProcessImport(callee, sourceCode));
  return (
    callee?.type === 'MemberExpression' &&
    launchers.has(memberName(callee, sourceCode)) &&
    childProcessObject(callee.object, sourceCode)
  );
};

const pathParts = (
  node: Node | null | undefined,
  sourceCode: SourceCode,
  seen: Set<Node> = new Set(),
): readonly string[] => {
  const current = unwrapped(node);
  if (!current || seen.has(current)) return [];
  seen.add(current);
  const text = staticString(current, sourceCode);
  if (typeof text === 'string') return [text];
  if (current.type === 'CallExpression' || current.type === 'NewExpression')
    return current.arguments.flatMap((argument) => pathParts(argument, sourceCode, seen));
  if (current.type === 'TemplateLiteral')
    return [current.quasis.map((quasi) => quasi.value.cooked ?? '').join('')];
  if (current.type === 'BinaryExpression' && current.operator === '+')
    return [
      [
        ...pathParts(current.left, sourceCode, seen),
        ...pathParts(current.right, sourceCode, seen),
      ].join(''),
    ];
  if (current.type !== 'Identifier') return [];
  const definition = binding(current, sourceCode)?.defs[0];
  return definition?.type === 'Variable' &&
    definition.parent?.type === 'VariableDeclaration' &&
    definition.parent.kind === 'const' &&
    definition.node.type === 'VariableDeclarator'
    ? pathParts(definition.node.init, sourceCode, seen)
    : [];
};

const throughShell = (node: Node | undefined, sourceCode: SourceCode): boolean => {
  const options = unwrapped(node);
  if (options?.type !== 'ObjectExpression') return false;
  return options.properties.some(
    (property) =>
      property.type === 'Property' &&
      !property.computed &&
      property.key.type === 'Identifier' &&
      property.key.name === 'shell' &&
      !(
        property.value.type === 'Literal' &&
        (property.value.value === false || property.value.value === null)
      ) &&
      !(property.value.type === 'Identifier' && property.value.name === 'undefined') &&
      staticString(property.value, sourceCode) !== '',
  );
};

const plugin: Plugin = {
  meta: { name: 'launch-policy' },
  rules: {
    'package-bin': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          packageBin:
            "Found a launch of {{command}}, a command that a package installs in node_modules/.bin. On Windows that directory holds only .cmd and PowerShell shims, and spawn and execFile cannot run them without a shell. Resolve the package's JavaScript entry with createRequire(import.meta.url).resolve and run it with process.execPath, as control/scripts/compile-typescript.ts does. A suppression comment is not the fix.",
        },
      },
      create(context) {
        const bins = (packageBins ??= readPackageBins());
        const sourceCode = context.sourceCode;
        return {
          CallExpression(node) {
            if (!launchesProcess(node.callee, sourceCode)) return;
            const parts = pathParts(node.arguments[0], sourceCode);
            const command = parts.join('/');
            const named = parts.length === 1 && bins.has(command);
            if (!named && !binPath.test(command)) return;
            if (node.arguments.slice(1).some((argument) => throughShell(argument, sourceCode)))
              return;
            context.report({ node, messageId: 'packageBin', data: { command } });
          },
        };
      },
    },
  },
};

export default plugin;
