import { existsSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Plugin } from './plugin-api.ts';
import { calleePath, staticString } from './scope-binding.ts';

const repositoryRoot = resolve(import.meta.dirname, '../..');
const launchers: ReadonlySet<string> = new Set(['spawn', 'spawnSync', 'execFile', 'execFileSync']);
const shimExtension = /\.(?:cmd|ps1|exe)$/iu;

const binDirectories = (): readonly string[] => {
  const packageRoots = [repositoryRoot];
  for (const top of readdirSync(repositoryRoot, { withFileTypes: true })) {
    if (!top.isDirectory() || top.name.startsWith('.') || top.name === 'node_modules') continue;
    const topPath = join(repositoryRoot, top.name);
    packageRoots.push(topPath);
    for (const nested of readdirSync(topPath, { withFileTypes: true }))
      if (nested.isDirectory() && nested.name !== 'node_modules')
        packageRoots.push(join(topPath, nested.name));
  }
  return packageRoots
    .map((root) => join(root, 'node_modules', '.bin'))
    .filter((directory) => existsSync(directory));
};

const packageBins = (): ReadonlySet<string> => {
  const directories = binDirectories();
  if (!directories.includes(join(repositoryRoot, 'node_modules', '.bin')))
    throw new Error(
      'launch-policy reads the package commands from node_modules/.bin, which is missing; run pnpm install --frozen-lockfile first',
    );
  return new Set(
    directories.flatMap((directory) =>
      readdirSync(directory).map((name) => name.replace(shimExtension, '')),
    ),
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
            "Found {{command}} launched by its bare name. {{command}} is a command that a package installs in node_modules/.bin, and on Windows that directory holds only .cmd and PowerShell shims, which spawn and execFile cannot run without a shell, so the launch fails there. Resolve the package's JavaScript entry with createRequire(import.meta.url).resolve and run it with process.execPath, as control/scripts/compile-typescript.ts does. A suppression comment is not the fix.",
        },
      },
      create(context) {
        const bins = packageBins();
        const sourceCode = context.sourceCode;
        return {
          CallExpression(node) {
            const name = calleePath(node.callee)?.split('.').at(-1);
            if (name === undefined || !launchers.has(name)) return;
            const command = staticString(node.arguments[0], sourceCode);
            if (typeof command === 'string' && bins.has(command))
              context.report({ node, messageId: 'packageBin', data: { command } });
          },
        };
      },
    },
  },
};

export default plugin;
