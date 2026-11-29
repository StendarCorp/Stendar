import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { enumerateWorkspacePackages } from '../open-source/check-readiness-classifications.ts';
import type { Node, NodeOf, Plugin, SourceCode } from './plugin-api.ts';
import { binding, memberName, specifierName, staticString, unwrapped } from './scope-binding.ts';

const repositoryRoot = resolve(import.meta.dirname, '../..');
const childProcessModules: ReadonlySet<unknown> = new Set(['child_process', 'node:child_process']);
const launcherName = /^(?:spawn|execFile|run)/u;
const shimExtension = /\.(?:cmd|ps1|exe)$/iu;
const binPath = /(?:^|[\\/])node_modules[\\/]\.bin[\\/]/u;

const readPackageBins = (): ReadonlySet<string> => {
  const rootBins = join(repositoryRoot, 'node_modules', '.bin');
  if (!existsSync(rootBins))
    throw new Error(
      'launch-policy reads the package commands from node_modules/.bin, which is missing; run pnpm install --frozen-lockfile first',
    );
  const workspace = readFileSync(join(repositoryRoot, 'pnpm-workspace.yaml'), 'utf8');
  const directories = [
    rootBins,
    ...enumerateWorkspacePackages(repositoryRoot, workspace).map((root) =>
      join(repositoryRoot, root, 'node_modules', '.bin'),
    ),
  ].filter((directory) => existsSync(directory));
  return new Set(
    directories.flatMap((directory) =>
      readdirSync(directory).map((name) => name.replace(shimExtension, '')),
    ),
  );
};

let packageBins: ReadonlySet<string> | undefined;

const importedName = (callee: NodeOf<'Identifier'>, sourceCode: SourceCode): string | undefined => {
  const definition = binding(callee, sourceCode)?.defs[0];
  return definition?.type === 'ImportBinding' &&
    definition.node.type === 'ImportSpecifier' &&
    definition.parent?.type === 'ImportDeclaration' &&
    childProcessModules.has(definition.parent.source.value)
    ? specifierName(definition.node.imported)
    : undefined;
};

const launcher = (node: Node, sourceCode: SourceCode): boolean => {
  const callee = unwrapped(node);
  if (callee?.type === 'Identifier')
    return launcherName.test(importedName(callee, sourceCode) ?? callee.name);
  if (callee?.type !== 'MemberExpression') return false;
  const name = memberName(callee, sourceCode);
  return typeof name === 'string' && launcherName.test(name);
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
      !(property.value.type === 'Literal' && property.value.value === false) &&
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
            "Found {{command}} launched through node_modules/.bin. A package installs {{command}} there. On Windows that directory holds only .cmd and PowerShell shims, and spawn and execFile cannot run them without a shell. Resolve the package's JavaScript entry with createRequire(import.meta.url).resolve and run it with process.execPath, as control/scripts/compile-typescript.ts does. A suppression comment is not the fix.",
        },
      },
      create(context) {
        packageBins ??= readPackageBins();
        const bins = packageBins;
        const sourceCode = context.sourceCode;
        return {
          CallExpression(node) {
            if (!launcher(node.callee, sourceCode)) return;
            const command = staticString(node.arguments[0], sourceCode);
            if (typeof command !== 'string') return;
            if (!bins.has(command) && !binPath.test(command)) return;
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
