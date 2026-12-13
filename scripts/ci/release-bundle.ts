import { build } from 'esbuild';
import type { BuildOptions, Message, Metafile } from 'esbuild';

import { nodeArtifact } from '../security/node-artifact.ts';
import { contains, readModules, type Module } from './modules.ts';

export const bundleEntry = 'interfaces/cli/dist/release/release-launcher.js';

export const bundleStorePrefix = 'node_modules/.pnpm/';

export const bundleExternals = {
  keytar:
    'an optional dependency that the release never ships, whose import failure the configured protected secret custody already handles',
  bufferutil:
    'an optional native speed-up that ws loads in a try and falls back to JavaScript without',
  'utf-8-validate':
    'an optional native speed-up that ws loads in a try and falls back to JavaScript without',
} as const;

export interface BundledPackage {
  readonly name: string;
  readonly version: string;
  readonly directory: string;
}

const storeEntry = /^([^/]+)\/node_modules\/((?:@[^/]+\/)?[^/]+)\/(?:.+)$/u;

export const bundledStorePackage = (input: string): BundledPackage | undefined => {
  if (!input.startsWith(bundleStorePrefix)) return undefined;
  const match = storeEntry.exec(input.slice(bundleStorePrefix.length));
  if (match === null) return undefined;
  const [, store = '', name = ''] = match;
  const prefix = `${name.replace('/', '+')}@`;
  if (!store.startsWith(prefix)) {
    throw new Error(
      `the bundle holds ${input}, whose store directory ${store} does not name ${name} and its version, so the release cannot record the version it ships. Install with pnpm and bundle from that install.`,
    );
  }
  const [version = ''] = store.slice(prefix.length).split('_');
  return {
    name,
    version,
    directory: `${bundleStorePrefix}${store}/node_modules/${name}`,
  };
};

export function bundledPackages(metafile: Metafile): readonly BundledPackage[] {
  const found = new Map<string, BundledPackage>();
  for (const input of Object.keys(metafile.inputs)) {
    const bundled = bundledStorePackage(input);
    if (bundled !== undefined) found.set(`${bundled.name}@${bundled.version}`, bundled);
  }
  return [...found.values()].toSorted((left, right) => left.name.localeCompare(right.name));
}

export function bundledSourceFiles(metafile: Metafile): readonly string[] {
  const sources = new Set<string>();
  for (const input of Object.keys(metafile.inputs)) {
    if (bundledStorePackage(input) !== undefined) continue;
    if (input.startsWith('/') || input.startsWith('..') || input.includes('node_modules')) {
      throw new Error(
        `the bundle holds ${input}, which is neither a file of this repository nor a package of its install. Bundle the built workspace from the repository root.`,
      );
    }
    if (input.endsWith('.json')) {
      sources.add(input);
      continue;
    }
    const source = input.replace('/dist/', '/src/').replace(/\.js$/u, '.ts');
    if (source === input) {
      throw new Error(
        `the bundle holds ${input}, which is not a built JavaScript file under a package's dist directory, so the release cannot name the source it came from. Build the workspace and bundle its dist output.`,
      );
    }
    sources.add(source);
  }
  return [...sources].toSorted();
}

export function bundledWorkspaceDirectories({
  metafile,
  directories,
}: {
  readonly metafile: Metafile;
  readonly directories: readonly string[];
}): readonly string[] {
  const sources = bundledSourceFiles(metafile);
  return directories.filter((directory) =>
    sources.some((source) => directory !== '.' && contains(directory, source)),
  );
}

export function bundledModuleFailures({
  metafile,
  modules,
}: {
  readonly metafile: Metafile;
  readonly modules: readonly Module[];
}): string[] {
  const roots = modules.flatMap((entry) =>
    entry.roots.map((root) => ({ id: entry.id, root, module: entry })),
  );
  return bundledSourceFiles(metafile).flatMap((source) => {
    const owners = roots.filter(({ root }) => contains(root, source));
    if (owners.length !== 1) {
      return [
        `${source} is in the release bundle and ${owners.length === 0 ? 'no' : `${owners.length} declared`} module roots own it; give it exactly one root in scripts/ci/modules.json`,
      ];
    }
    const [owner] = owners;
    if (owner === undefined) return [];
    if (owner.module.testOnly === true || owner.module.tooling === true) {
      return [
        `${source} is in the release bundle and belongs to ${owner.id}, which scripts/ci/modules.json marks as ${owner.module.testOnly === true ? 'test-only' : 'tooling'}; the release ships neither`,
      ];
    }
    return [];
  });
}

export const esbuildNodeTarget = (nodeVersion: string): string => {
  const [major] = nodeVersion.split('.');
  if (major === undefined || !/^[0-9]+$/u.test(major)) {
    throw new Error(
      `scripts/security/node-artifacts.json names Node ${nodeVersion}, which has no major version for the esbuild target. Pin a <major>.<minor>.<patch> version.`,
    );
  }
  return `node${major}`;
};

export const releaseBundleOptions = ({
  repositoryRoot,
  entry,
  outputFile,
}: {
  readonly repositoryRoot: string;
  readonly entry: string;
  readonly outputFile: string;
}) =>
  ({
    absWorkingDir: repositoryRoot,
    entryPoints: [entry],
    outfile: outputFile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: esbuildNodeTarget(nodeArtifact('linux_x64').version),
    external: Object.keys(bundleExternals),
    banner: {
      js: "import { createRequire as nodeCreateRequire } from 'node:module';\nconst require = nodeCreateRequire(import.meta.url);",
    },
    metafile: true,
    logLevel: 'silent',
  }) as const satisfies BuildOptions;

export function refuseBundleWarnings({
  entry,
  warnings,
}: {
  readonly entry: string;
  readonly warnings: readonly Message[];
}): void {
  if (warnings.length > 0) {
    throw new Error(
      `bundling ${entry} into one release program warned about ${warnings
        .map((warning) => `${warning.location?.file ?? entry}: ${warning.text}`)
        .join(
          '; ',
        )}. Fix the shipped code; the release ships only a bundle that esbuild builds without a warning.`,
    );
  }
}

export interface ReleaseBundle {
  readonly outputFile: string;
  readonly metafile: Metafile;
  readonly packages: readonly BundledPackage[];
}

export async function bundleReleaseProgram({
  repositoryRoot,
  entry,
  outputFile,
}: {
  readonly repositoryRoot: string;
  readonly entry: string;
  readonly outputFile: string;
}): Promise<ReleaseBundle> {
  const result = await build(releaseBundleOptions({ repositoryRoot, entry, outputFile }));
  refuseBundleWarnings({ entry, warnings: result.warnings });
  const failures = bundledModuleFailures({
    metafile: result.metafile,
    modules: readModules(repositoryRoot),
  });
  if (failures.length > 0) {
    throw new Error(
      `the release bundle holds code that no shipped module owns:\n${failures.join('\n')}`,
    );
  }
  return {
    outputFile,
    metafile: result.metafile,
    packages: bundledPackages(result.metafile),
  };
}
