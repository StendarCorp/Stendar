import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { contains, readModules, type Module } from './modules.ts';
import { deriveWorkspacePackages } from './repository-facts.ts';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

export interface InventoryPackage {
  readonly name: string;
  readonly directory: string;
}

function roleOf(entry: Module): 'control' | 'feature' | 'other' {
  if (entry.roots.some((root) => contains('control', root))) return 'control';
  if (entry.roots.some((root) => contains('features', root))) return 'feature';
  return 'other';
}

export function registrationInventory({
  modules,
  packages,
}: {
  readonly modules: readonly Module[];
  readonly packages: readonly InventoryPackage[];
}) {
  return {
    modules: modules.map((entry) => ({
      id: entry.id,
      role: roleOf(entry),
      testOnly: entry.testOnly === true,
      tooling: entry.tooling === true,
      roots: entry.roots,
    })),
    registrations: modules.flatMap((entry) =>
      (entry.registrations ?? []).map((registration) => ({
        namespace: registration.namespace,
        ownerModuleId: entry.id,
        sourcePath: registration.sourcePath,
        targetInterface: registration.targetInterface,
        registeredByModuleId: registration.registeredByModuleId,
      })),
    ),
    packages,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [output, ...extra] = process.argv.slice(2);
  if (output === undefined || extra.length)
    throw new TypeError('usage: registration-inventory.ts <output-path>');
  const target = resolve(output);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(
    target,
    `${JSON.stringify(registrationInventory({ modules: readModules(repoRoot), packages: deriveWorkspacePackages(repoRoot).map(({ name, path }) => ({ name, directory: path })) }), null, 2)}\n`,
  );
}
