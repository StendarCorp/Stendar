import { execFileSync, spawnSync } from 'node:child_process';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import {
  releaseContentFailures,
  releaseContentRemedy,
  releaseMcpCommands,
  releaseRemedySeparator,
} from '../../scripts/ci/release-contents.ts';
import {
  copyReleaseReadme,
  copyShippedTexts,
  releaseStampText,
  workspaceComponents,
  writeThirdPartyNotices,
} from '../../scripts/ci/release-tarball.ts';
import type {
  CompiledNotices,
  RecordedLicenses,
  WorkspaceComponent,
} from '../../scripts/ci/release-tarball.ts';
import {
  bundleEntry,
  bundleExternals,
  type BundledPackage,
} from '../../scripts/ci/release-bundle.ts';
import { packagedAddons } from '../../control/src/resources/packaged.ts';
import { relativeReadmeLinks } from '../../scripts/ci/release-readme-links.ts';
import { enumerateWorkspacePackages } from '../../scripts/open-source/check-readiness-classifications.ts';
import { manifestDependencySections } from '../../scripts/security/ioc-rules.ts';
import { readModules } from '../../scripts/ci/modules.ts';
import { requireLane } from '../applicability.js';
import { matching } from '../matchers.js';
import { isolatedChildEnvironment } from '../isolated-home.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
const workspaceYaml = readFileSync(join(root, 'pnpm-workspace.yaml'), 'utf8');
const packagePaths = ['.', ...enumerateWorkspacePackages(root, workspaceYaml)];

function readManifest(packagePath: string): Record<string, unknown> {
  const manifest: unknown = JSON.parse(
    readFileSync(join(root, packagePath, 'package.json'), 'utf8'),
  );
  if (typeof manifest !== 'object' || manifest === null || Array.isArray(manifest)) {
    throw new Error(`${packagePath}/package.json must contain a package manifest object`);
  }
  return Object.fromEntries(Object.entries(manifest));
}

const packages = packagePaths.map((packagePath) => ({
  packagePath,
  manifest: readManifest(packagePath),
}));
const stendarPackageName = /^(?:@stendar\/|stendar(?:-|$))/;
const publicationCommand = /\b(?:npm|pnpm|yarn|bun|changesets?|lerna)\b[^\n;&|]*\bpublish\b/;
const npmCredentials = /\b(?:NPM_TOKEN|NODE_AUTH_TOKEN|NPM_AUTH_TOKEN)\b|_authToken/i;

function dependencyEntries(manifest: Record<string, unknown>) {
  return ['dependencies', 'peerDependencies'].flatMap((blockName) => {
    const block = manifest[blockName];
    if (block === undefined) return [];
    if (typeof block !== 'object' || block === null || Array.isArray(block)) {
      throw new Error(`${String(manifest.name)} ${blockName} must contain dependencies`);
    }
    return Object.entries(block);
  });
}

describe('integration: package distribution', () => {
  it('reports each README link that names a repository path, by line, and accepts anchors and web addresses', () => {
    expect(
      relativeReadmeLinks([
        {
          file: 'apps/example/README.md',
          source: '[a](../guide.md)\n[b](/LICENSE)\n[c](#setup)\n[d](https://docs.stendar.com/)\n',
        },
      ]),
    ).toEqual([
      'apps/example/README.md line 1 links ../guide.md by a path inside the repository; link it by its https://github.com/StendarCorp/Stendar/blob/main address or its docs site address, so the link resolves wherever the README is read',
      'apps/example/README.md line 2 links /LICENSE by a path inside the repository; link it by its https://github.com/StendarCorp/Stendar/blob/main address or its docs site address, so the link resolves wherever the README is read',
    ]);
  });

  it('links every file from a workspace package README by its absolute address, so the link resolves wherever the README is read', () => {
    expect(
      relativeReadmeLinks(
        packagePaths
          .map((packagePath) => posix.join(packagePath, 'README.md'))
          .filter((file) => existsSync(join(root, file)))
          .map((file) => ({ file, source: readFileSync(join(root, file), 'utf8') })),
      ),
    ).toEqual([]);
  });

  it('keeps every active workspace package private and unpublished', () => {
    expect(packages.length).toBeGreaterThan(1);
    for (const { packagePath, manifest } of packages) {
      expect
        .soft(manifest.private, `${packagePath}/package.json must set private: true`)
        .toBe(true);
      expect
        .soft(
          manifest.publishConfig,
          `${packagePath}/package.json must remove publishConfig; Stendar does not publish npm packages`,
        )
        .toBeUndefined();
    }
  });

  it('describes every active workspace package in its manifest', () => {
    for (const { packagePath, manifest } of packages) {
      expect
        .soft(manifest.description, `${packagePath}/package.json must set a description`)
        .toEqual(matching.stringMatching(/\S/u));
    }
  });

  it('documents in the CLI configuration only variables that product source reads', () => {
    const readme = readFileSync(join(root, 'interfaces/cli/README.md'), 'utf8');
    const section = readme.split(/^## /mu).find((part) => part.startsWith('Configuration\n'));
    const names = new Set(section?.match(/\bSTENDAR_[A-Z0-9_]+\b/gu) ?? []);
    expect(names.size).toBeGreaterThan(0);
    const productSources = [
      'apps',
      'interfaces',
      'ai',
      'harness',
      'control',
      'features',
      'sdk',
    ].map((directory) => `:(glob)${directory}/**/src/**/*.ts`);
    for (const name of names) {
      const search = spawnSync('git', ['grep', '-q', '-w', '-F', name, '--', ...productSources], {
        cwd: root,
      });
      expect
        .soft(search.status, `the CLI README documents ${name}, which no product source reads`)
        .toBe(0);
    }
  });

  it('keeps the MCP package in exactly one active workspace location', () => {
    expect(
      packages
        .filter(({ manifest }) => manifest.name === '@stendar/mcp')
        .map(({ packagePath }) => packagePath),
    ).toEqual(['ai/mcp']);
  });

  it('keeps CLI and MCP built entry points and local workspace dependencies', () => {
    const workspaceNames = new Set(
      packages.flatMap(({ manifest }) =>
        typeof manifest.name === 'string' ? [manifest.name] : [],
      ),
    );
    const declaredExports: Readonly<Record<string, unknown>> = {
      'interfaces/cli': {
        '.': { types: './dist/index.d.ts', import: './dist/index.js' },
        './release': {
          types: './dist/release/release-layout.d.ts',
          import: './dist/release/release-layout.js',
        },
      },
      'ai/mcp': {
        '.': { types: './dist/index.d.ts', import: './dist/index.js' },
        './stdio': { types: './dist/programs/stdio.d.ts', import: './dist/programs/stdio.js' },
      },
    };
    for (const packagePath of ['interfaces/cli', 'ai/mcp']) {
      const manifest = readManifest(packagePath);
      expect(manifest.files, packagePath).toEqual(['dist', 'README.md']);
      expect(manifest.exports, packagePath).toEqual(declaredExports[packagePath]);
      for (const [name, version] of dependencyEntries(manifest)) {
        expect(typeof version, `${packagePath} dependency ${name}`).toBe('string');
        if (
          (stendarPackageName.test(name) && !workspaceNames.has(name)) ||
          String(version).startsWith('workspace:')
        ) {
          expect(
            workspaceNames.has(name),
            `${packagePath} dependency ${name} must resolve to an active workspace package`,
          ).toBe(true);
          expect(version, `${packagePath} dependency ${name} must use the workspace`).toBe(
            'workspace:*',
          );
        }
      }
    }
  });

  it('has no npm publication commands or credentials in package scripts or workflows', () => {
    const workflowsPath = join(root, '.github/workflows');
    const workflows = readdirSync(workflowsPath).filter((file) => /\.ya?ml$/.test(file));
    expect(workflows.length).toBeGreaterThan(0);
    const publicationPaths = [
      ...packages.map(({ packagePath, manifest }) => ({
        path: `${packagePath}/package.json`,
        content: JSON.stringify(manifest.scripts ?? {}),
      })),
      ...workflows.map((file) => ({
        path: `.github/workflows/${file}`,
        content: readFileSync(join(workflowsPath, file), 'utf8'),
      })),
    ];
    for (const { path, content } of publicationPaths) {
      expect(content, `${path} must remove npm publication commands`).not.toMatch(
        publicationCommand,
      );
      expect(content, `${path} must not configure npm publishing credentials`).not.toMatch(
        npmCredentials,
      );
      expect(content, `${path} must not use npm publication actions`).not.toMatch(
        /\b(?:changesets\/action|JS-DevTools\/npm-publish|pascalgn\/npm-publish-action)@/i,
      );
    }
  });
});

const verificationVenuePackage = '@stendar/verification-venue';
const verificationVenuePath = 'tooling/verification-venue';
const verificationDaemonBin = 'stendar-verification-daemon';
const scannedDistDirectories = ['apps/local-runtime/dist', 'interfaces/cli/dist'];
const verificationVenueText = /[\w@./-]*verification-venue[\w@./-]*/g;

function declaredBinNames(manifest: Record<string, unknown>): readonly string[] {
  const bin = manifest.bin;
  if (bin === undefined) return [];
  if (typeof bin === 'string') return [String(manifest.name).replace(/^@[^/]+\//, '')];
  if (typeof bin !== 'object' || bin === null || Array.isArray(bin)) {
    throw new Error(`${String(manifest.name)} bin must be a path or a map of commands`);
  }
  return Object.keys(bin);
}

function filesUnder(directory: string): readonly string[] {
  return readdirSync(join(root, directory), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name).slice(root.length).split('\\').join('/'));
}

describe('integration: verification venue release exclusion', () => {
  it('keeps the verification venue package private', () => {
    const venue = packages.filter(({ manifest }) => manifest.name === verificationVenuePackage);
    expect(venue.map(({ packagePath }) => packagePath)).toEqual([verificationVenuePath]);
    expect(venue[0]?.manifest.private).toBe(true);
  });

  it('keeps every workspace package outside tooling from depending on the verification venue', () => {
    const dependents = packages
      .filter(({ packagePath }) => packagePath !== 'tooling' && !packagePath.startsWith('tooling/'))
      .filter(({ manifest }) =>
        ['dependencies', 'peerDependencies', 'optionalDependencies'].some((blockName) => {
          const block = manifest[blockName];
          return typeof block === 'object' && block !== null && verificationVenuePackage in block;
        }),
      )
      .map(({ packagePath }) => packagePath);
    expect(dependents).toEqual([]);
  });

  it('declares the verification daemon bin only in the verification venue package', () => {
    expect(
      packages
        .filter(({ manifest }) => declaredBinNames(manifest).includes(verificationDaemonBin))
        .map(({ packagePath }) => packagePath),
    ).toEqual([verificationVenuePath]);
  });

  it('keeps verification-venue text out of the built runtime and CLI except the comparator module ID', () => {
    for (const directory of scannedDistDirectories) {
      expect(
        existsSync(join(root, directory)),
        `${directory} must exist after the workspace build`,
      ).toBe(true);
    }
    const matches = scannedDistDirectories.flatMap((directory) =>
      filesUnder(directory).flatMap((file) =>
        [...readFileSync(join(root, file), 'utf8').matchAll(verificationVenueText)].map(
          ([text]) => ({ file, text }),
        ),
      ),
    );
    expect(matches).toEqual([
      {
        file: 'apps/local-runtime/dist/composition/daemon.js',
        text: 'package-verification-venue',
      },
    ]);
  });
});

const mcpPackagePath = 'ai/mcp';
const mcpDistDirectory = `${mcpPackagePath}/dist`;
const importPrefix = String.raw`(?:\bfrom\s*|\bimport\s*\(?\s*)`;
const importedSpecifiers = new RegExp(String.raw`${importPrefix}["']([^"']+)["']`, 'g');

function stendarNamesOutsideWorkspace(names: readonly string[]): readonly string[] {
  const workspaceNames = new Set(repositoryComponents.map(({ name }) => name));
  return names.filter((name) => stendarPackageName.test(name) && !workspaceNames.has(name));
}

describe('integration: built MCP package contents', () => {
  it('depends on and imports no Stendar package outside the workspace', () => {
    expect(
      existsSync(join(root, mcpDistDirectory)),
      `${mcpDistDirectory} must exist after build`,
    ).toBe(true);
    const dependencies = dependencyEntries(readManifest(mcpPackagePath)).map(([name]) => name);
    const imports = filesUnder(mcpDistDirectory)
      .filter((file) => file.endsWith('.js'))
      .flatMap((file) =>
        [...readFileSync(join(root, file), 'utf8').matchAll(importedSpecifiers)].map(
          ([, specifier]) => String(specifier).split('/').slice(0, 2).join('/'),
        ),
      );
    expect(stendarNamesOutsideWorkspace(dependencies)).toEqual([]);
    expect(stendarNamesOutsideWorkspace(imports)).toEqual([]);
  });

  it('declares exactly the stdio and HTTP commands', () => {
    expect(declaredBinNames(readManifest(mcpPackagePath)).toSorted()).toEqual(releaseMcpCommands);
  });
});

const localRuntimePath = 'apps/local-runtime';
const localRuntimeSource = `${localRuntimePath}/src`;
const localRuntimeDist = `${localRuntimePath}/dist`;
const builtExtensions = ['.d.ts.map', '.js.map', '.d.ts', '.js'];

function underRoot(file: string, directory: string): boolean {
  return file === directory || file.startsWith(`${directory}/`);
}

function moduleRuntimeRoots(): readonly string[] {
  return readModules(root)
    .flatMap((entry) => entry.roots)
    .filter((path) => underRoot(path, localRuntimeSource));
}

function compiledSource(builtFile: string): string | undefined {
  if (!underRoot(builtFile, localRuntimeDist)) return undefined;
  const relative = builtFile.slice(localRuntimeDist.length);
  const nativeAddon = /^\/native\/([a-z][a-z0-9-]*)\.node$/u.exec(relative);
  if (nativeAddon !== null) return `${localRuntimeSource}/adapters/${nativeAddon[1]}.c`;
  const extension = builtExtensions.find((candidate) => relative.endsWith(candidate));
  if (extension === undefined) return undefined;
  return `${localRuntimeSource}${relative.slice(0, -extension.length)}.ts`;
}

function compiledFromRoots(builtFile: string, roots: readonly string[]): boolean {
  const source = compiledSource(builtFile);
  return source !== undefined && roots.some((directory) => underRoot(source, directory));
}

function manifestTargets(value: unknown): readonly string[] {
  if (typeof value === 'string') return [value];
  if (typeof value !== 'object' || value === null) return [];
  return Object.values(value).flatMap(manifestTargets);
}

describe('integration: legacy runtime release exclusion', () => {
  it('builds every local-runtime output file only from the module roots under src', () => {
    const roots = moduleRuntimeRoots();
    expect(roots.length).toBeGreaterThan(0);
    expect(
      existsSync(join(root, localRuntimeDist)),
      `${localRuntimeDist} must exist after build`,
    ).toBe(true);
    const builtFiles = filesUnder(localRuntimeDist);
    expect(builtFiles.length).toBeGreaterThan(0);
    expect(builtFiles.filter((file) => !compiledFromRoots(file, roots))).toEqual([]);
  });

  it('declares no Stendar package outside the workspace in any local-runtime dependency block', () => {
    const manifest = readManifest(localRuntimePath);
    const declared = manifestDependencySections.flatMap((blockName) => {
      const block = manifest[blockName];
      if (typeof block !== 'object' || block === null) return [];
      return Object.keys(block);
    });
    expect(stendarNamesOutsideWorkspace(declared)).toEqual([]);
  });

  it('points every local-runtime export, entry, and bin at output built from the module roots', () => {
    const roots = moduleRuntimeRoots();
    const manifest = readManifest(localRuntimePath);
    const outsideTargets = ['exports', 'main', 'types', 'bin']
      .flatMap((field) => manifestTargets(manifest[field]))
      .filter((target) => !compiledFromRoots(posix.join(localRuntimePath, target), roots));
    expect(outsideTargets).toEqual([]);
  });
});

const nvmrcVersion = readFileSync(join(root, '.nvmrc'), 'utf8').trim();
const releaseVersion = '0.1.0-beta.1';
const releaseTop = `stendar-${releaseVersion}`;
const releaseTarballName = `${releaseTop}-linux-x64.tar.gz`;
const releaseScratch: string[] = [];

afterEach(() => {
  for (const directory of releaseScratch.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

const repositoryComponents = workspaceComponents(root);

const contentFailures = (tarballPath: string): readonly string[] =>
  releaseContentFailures({
    tarballPath,
    nodeVersion: nvmrcVersion,
    repositoryRoot: root,
    readmeFile: join(root, 'README.md'),
    components: repositoryComponents,
  });

const makeFixtureDirectory = (directory: string): void => {
  if (existsSync(directory)) return;
  makeFixtureDirectory(dirname(directory));
  mkdirSync(directory);
  chmodSync(directory, 0o755);
};

const writeFixtureFile = (file: string, content: string, mode = 0o644): void => {
  makeFixtureDirectory(dirname(file));
  writeFileSync(file, content);
  chmodSync(file, mode);
};

const writeFixturePackage = (
  directory: string,
  manifest: Record<string, unknown>,
  files: Record<string, string> = {},
): void => {
  writeFixtureFile(join(directory, 'package.json'), `${JSON.stringify(manifest)}\n`);
  for (const [file, content] of Object.entries(files)) {
    writeFixtureFile(join(directory, file), content);
  }
};

const linkFixture = (target: string, link: string): void => {
  makeFixtureDirectory(dirname(link));
  symlinkSync(target, link);
};

const storePackage = (store: string, name: string): string =>
  `node_modules/.pnpm/${store}/node_modules/${name}`;

const runtimePackageDirectory = 'apps/local-runtime';
const bindingStore = 'better-sqlite3-multiple-ciphers@13.0.3_patch_hash=0b54ee';
const bindingDirectory = storePackage(bindingStore, 'better-sqlite3-multiple-ciphers');
const zodDirectory = storePackage('zod@4.4.1', 'zod');
const sdkCorePackage = '@stendar/core';
const sdkCoreDirectory = 'sdk/core';

const fixtureBundled: readonly BundledPackage[] = [
  {
    name: 'better-sqlite3-multiple-ciphers',
    version: '13.0.3',
    directory: bindingDirectory,
  },
  { name: 'zod', version: '4.4.1', directory: zodDirectory },
];

const fixtureBundledWorkspace: readonly WorkspaceComponent[] = [
  { name: sdkCorePackage, directory: sdkCoreDirectory, license: 'Apache-2.0' },
  { name: '@stendar/control', directory: 'control', license: 'AGPL-3.0-only' },
];

const fixtureRecordedLicenses: RecordedLicenses = {
  'better-sqlite3-multiple-ciphers@13.0.3': { license: 'MIT' },
  'zod@4.4.1': { license: 'MIT' },
};

const fixtureCompiledNotices: CompiledNotices = {
  'better-sqlite3-multiple-ciphers@13.0.3': {
    binary: 'build/Release/better_sqlite3.node',
    components: [
      {
        component: 'Fixture SQL engine 1.0.0',
        license: 'blessing',
        text: ['fixture blessing text'],
      },
      {
        component: 'Fixture cipher 2.0.0',
        license: 'MIT',
        text: ['fixture cipher license', '', 'second paragraph'],
      },
    ],
  },
};

const clearGroupAndOtherWrite = (directory: string): void => {
  chmodSync(directory, 0o755);
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) clearGroupAndOtherWrite(path);
    if (entry.isFile()) chmodSync(path, statSync(path).mode & 0o755);
  }
};

const seaFuseOn = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2:1';

const executableFile = (content: string): string => `\u007fELF ${content}\n`;

const bundledInputs = [
  `${bindingDirectory}/lib/database.js`,
  `${zodDirectory}/index.js`,
  `${sdkCoreDirectory}/dist/index.js`,
  'control/dist/index.js',
  'apps/local-runtime/dist/composition/daemon.js',
  'interfaces/cli/dist/release/release-launcher.js',
];

const fixtureCommit = '0123456789abcdef0123456789abcdef01234567';

const singleExecutable = ({
  nodeVersion = nvmrcVersion,
  stamp = releaseStampText({ version: releaseVersion, commit: fixtureCommit }),
  inputs = bundledInputs,
}: {
  readonly nodeVersion?: string;
  readonly stamp?: string;
  readonly inputs?: readonly string[];
} = {}): string =>
  [
    executableFile('single executable application'),
    seaFuseOn,
    `v${nodeVersion}`,
    stamp,
    ...inputs.map((input) => `// ${input}`),
    '',
  ].join('\n');

const addonPath = (key: keyof typeof packagedAddons): string => `lib/${packagedAddons[key].file}`;

const fixtureNodeLicenseFile = (checkout: string): string => join(checkout, 'node-license');

const fixtureCheckout = (workspace: string): string => {
  const checkout = join(workspace, 'checkout');
  writeFixtureFile(fixtureNodeLicenseFile(checkout), 'Node.js license text\n');
  writeFixturePackage(
    join(checkout, bindingDirectory),
    { name: 'better-sqlite3-multiple-ciphers', version: '13.0.3', license: 'MIT' },
    {
      LICENSE: 'better-sqlite3 license text\n',
      'build/Release/better_sqlite3.node': 'binding',
    },
  );
  writeFixturePackage(
    join(checkout, zodDirectory),
    { name: 'zod', version: '4.4.1', license: 'MIT' },
    { LICENSE: 'zod license text\n', 'index.js': '' },
  );
  writeFixtureFile(
    join(checkout, sdkCoreDirectory, 'LICENSE'),
    readFileSync(join(root, sdkCoreDirectory, 'LICENSE'), 'utf8'),
  );
  writeFixturePackage(join(checkout, runtimePackageDirectory), {
    name: 'local-runtime',
    version: '0.0.0',
    dependencies: { zod: '4.4.1', '@stendar/control': 'workspace:*' },
  });
  writeFixturePackage(join(checkout, runtimePackageDirectory, 'node_modules/zod'), {
    name: 'zod',
    version: '4.4.1',
  });
  return checkout;
};

const fixtureAddonPackages = (checkout: string): readonly string[] => [
  join(checkout, runtimePackageDirectory),
  join(checkout, bindingDirectory),
];

const fixtureNotices = ({
  checkout,
  release,
  bundled = fixtureBundled,
  bundledWorkspace = fixtureBundledWorkspace,
  addonPackages = fixtureAddonPackages(checkout),
  recordedLicenses = fixtureRecordedLicenses,
}: {
  readonly checkout: string;
  readonly release: string;
  readonly bundled?: readonly BundledPackage[];
  readonly bundledWorkspace?: readonly WorkspaceComponent[];
  readonly addonPackages?: readonly string[];
  readonly recordedLicenses?: RecordedLicenses;
}): void =>
  writeThirdPartyNotices({
    repositoryRoot: checkout,
    releaseRoot: release,
    nodeVersion: nvmrcVersion,
    nodeLicenseFile: fixtureNodeLicenseFile(checkout),
    bundled,
    bundledWorkspace,
    addonPackages,
    recordedLicenses,
    compiledNotices: fixtureCompiledNotices,
  });

const fixtureRelease = (): {
  readonly workspace: string;
  readonly release: string;
  readonly checkout: string;
} => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'stendar-release-contents-')));
  releaseScratch.push(workspace);
  const release = join(workspace, releaseTop);
  const checkout = fixtureCheckout(workspace);
  writeFixtureFile(join(release, 'bin/stendar'), singleExecutable(), 0o755);
  linkFixture('stendar', join(release, 'bin/stendar-mcp-http'));
  linkFixture('stendar', join(release, 'bin/stendar-mcp-stdio'));
  writeFixtureFile(join(release, addonPath('better-sqlite3')), executableFile('sqlite binding'));
  writeFixtureFile(join(release, addonPath('peer-uid')), executableFile('account check'));
  copyShippedTexts({ repositoryRoot: root, releaseRoot: release });
  copyReleaseReadme({ repositoryRoot: root, releaseRoot: release });
  fixtureNotices({ checkout, release });
  clearGroupAndOtherWrite(release);
  return { workspace, release, checkout };
};

const packFixture = (workspace: string): string => {
  const tarballPath = join(workspace, releaseTarballName);
  execFileSync('tar', ['-czf', tarballPath, '-C', workspace, releaseTop], {
    env: { ...isolatedChildEnvironment(), PATH: process.env.PATH, COPYFILE_DISABLE: '1' },
  });
  return tarballPath;
};

const appendedReadmeLine = readFileSync(join(root, 'README.md'), 'utf8').split('\n').length + 1;

const releaseFaults: readonly {
  readonly fault: string;
  readonly apply: (release: string) => void;
  readonly failures: readonly string[];
}[] = [
  {
    fault: 'the program is missing',
    apply: (release) => rmSync(join(release, 'bin/stendar')),
    failures: [
      'missing bin/stendar',
      'missing the program bin/stendar, the single executable that carries Node',
    ],
  },
  {
    fault: 'the program is a script instead of a single executable',
    apply: (release) => writeFixtureFile(join(release, 'bin/stendar'), '#!/bin/sh\n', 0o755),
    failures: [
      'the program bin/stendar is not a linux-x64 executable',
      'the program bin/stendar is not a Node single executable application',
      `the program bin/stendar holds no v${nvmrcVersion}, the Node version that .nvmrc pins`,
      `the program bin/stendar carries no release stamp asset that names ${releaseVersion} and the commit it was built from, so it cannot report the version it is`,
      `the program bin/stendar names no bundled input ${bundleEntry}`,
      'the program bin/stendar names no package of the install it bundled',
    ],
  },
  {
    fault: 'the program carries another Node than the pinned one',
    apply: (release) =>
      writeFixtureFile(
        join(release, 'bin/stendar'),
        singleExecutable({ nodeVersion: '0.0.1' }),
        0o755,
      ),
    failures: [
      `the program bin/stendar holds no v${nvmrcVersion}, the Node version that .nvmrc pins`,
    ],
  },
  {
    fault: 'the program names its version without the release stamp asset',
    apply: (release) =>
      writeFixtureFile(
        join(release, 'bin/stendar'),
        singleExecutable({ stamp: releaseVersion }),
        0o755,
      ),
    failures: [
      `the program bin/stendar carries no release stamp asset that names ${releaseVersion} and the commit it was built from, so it cannot report the version it is`,
    ],
  },
  {
    fault: 'the release stamp names no commit the release was built from',
    apply: (release) =>
      writeFixtureFile(
        join(release, 'bin/stendar'),
        singleExecutable({
          stamp: releaseStampText({ version: releaseVersion, commit: 'unknown' }),
        }),
        0o755,
      ),
    failures: [
      `the program bin/stendar carries no release stamp asset that names ${releaseVersion} and the commit it was built from, so it cannot report the version it is`,
    ],
  },
  {
    fault: 'the program lists no input for the module the bundle starts from',
    apply: (release) =>
      writeFixtureFile(
        join(release, 'bin/stendar'),
        singleExecutable({ inputs: bundledInputs.filter((input) => input !== bundleEntry) }),
        0o755,
      ),
    failures: [`the program bin/stendar names no bundled input ${bundleEntry}`],
  },
  {
    fault: 'the program lists no package of the install it bundled',
    apply: (release) =>
      writeFixtureFile(
        join(release, 'bin/stendar'),
        singleExecutable({ inputs: [bundleEntry, 'control/dist/index.js'] }),
        0o755,
      ),
    failures: ['the program bin/stendar names no package of the install it bundled'],
  },
  {
    fault: 'a second Node ships beside the program',
    apply: (release) =>
      writeFixtureFile(join(release, 'node/bin/node'), executableFile('another node'), 0o755),
    failures: ['unexpected node', 'unexpected node/bin', 'unexpected node/bin/node'],
  },
  {
    fault: 'a shipped module ships beside the program instead of inside it',
    apply: (release) => writeFixtureFile(join(release, 'lib/cli/dist/cli.js'), ''),
    failures: ['unexpected lib/cli', 'unexpected lib/cli/dist', 'unexpected lib/cli/dist/cli.js'],
  },
  {
    fault: 'a package tree ships beside the program',
    apply: (release) =>
      writeFixturePackage(join(release, 'lib/cli/node_modules/zod'), { name: 'zod' }),
    failures: [
      'unexpected lib/cli',
      'unexpected lib/cli/node_modules',
      'unexpected lib/cli/node_modules/zod',
      'unexpected lib/cli/node_modules/zod/package.json',
    ],
  },
  {
    fault: 'a launcher is missing',
    apply: (release) => rmSync(join(release, 'bin/stendar-mcp-stdio')),
    failures: ['missing bin/stendar-mcp-stdio', 'missing the launcher bin/stendar-mcp-stdio'],
  },
  {
    fault: 'a launcher is a second copy of the program instead of a link to it',
    apply: (release) => {
      rmSync(join(release, 'bin/stendar-mcp-stdio'));
      writeFixtureFile(join(release, 'bin/stendar-mcp-stdio'), singleExecutable(), 0o755);
    },
    failures: ['the launcher bin/stendar-mcp-stdio is not a link to stendar'],
  },
  {
    fault: 'a launcher reaches the program by another path instead of naming it',
    apply: (release) => {
      rmSync(join(release, 'bin/stendar-mcp-stdio'));
      linkFixture('./stendar', join(release, 'bin/stendar-mcp-stdio'));
    },
    failures: ['the launcher bin/stendar-mcp-stdio links to ./stendar, not stendar'],
  },
  {
    fault: 'an unlisted launcher ships',
    apply: (release) => writeFixtureFile(join(release, 'bin/stendar-extra'), '#!/bin/sh\n', 0o755),
    failures: ['unexpected bin/stendar-extra'],
  },
  {
    fault: 'a native addon is missing',
    apply: (release) => rmSync(join(release, addonPath('better-sqlite3'))),
    failures: [
      `missing ${addonPath('better-sqlite3')}`,
      `missing the native addon ${addonPath('better-sqlite3')}`,
    ],
  },
  {
    fault: 'a native addon is not a shared object',
    apply: (release) => writeFixtureFile(join(release, addonPath('peer-uid')), 'not an addon\n'),
    failures: [`the native addon ${addonPath('peer-uid')} is not a linux-x64 shared object`],
  },
  {
    fault: 'a third native addon ships',
    apply: (release) => writeFixtureFile(join(release, 'lib/other.node'), executableFile('other')),
    failures: ['unexpected lib/other.node'],
  },
  {
    fault: 'the licence text is missing',
    apply: (release) => rmSync(join(release, 'LICENSE')),
    failures: ['missing LICENSE', 'missing the shipped text LICENSE'],
  },
  {
    fault: 'the licence text differs from the repository text',
    apply: (release) => appendFileSync(join(release, 'LICENSE'), 'x'),
    failures: ["LICENSE differs from the repository's LICENSE"],
  },
  {
    fault: 'the additional permission is missing',
    apply: (release) => rmSync(join(release, 'LICENSE-ADDITIONAL-PERMISSION')),
    failures: [
      'missing LICENSE-ADDITIONAL-PERMISSION',
      'missing the shipped text LICENSE-ADDITIONAL-PERMISSION',
    ],
  },
  {
    fault: 'the README is missing',
    apply: (release) => rmSync(join(release, 'README.md')),
    failures: ['missing README.md', 'missing the release README README.md'],
  },
  {
    fault: 'the README differs from the repository text',
    apply: (release) => appendFileSync(join(release, 'README.md'), 'x'),
    failures: ["README.md differs from the repository's README.md"],
  },
  {
    fault: 'the README links a path that the release does not ship',
    apply: (release) =>
      appendFileSync(
        join(release, 'README.md'),
        '\n![logo](docs/logo.png)\n[licence](LICENSE#text)\n[site](//example.com/x)\n[query](LICENSE?x)\n[encoded](LICENSE%2DADDITIONAL-PERMISSION)\n[up](../x.md)\n',
      ),
    failures: [
      "README.md differs from the repository's README.md",
      `README.md line ${appendedReadmeLine} links docs/logo.png, a path that the release does not ship`,
      `README.md line ${appendedReadmeLine + 5} links ../x.md, a path that the release does not ship`,
    ],
  },
  {
    fault: 'the notices file is missing',
    apply: (release) => rmSync(join(release, 'THIRD_PARTY_NOTICES.txt')),
    failures: [
      'missing THIRD_PARTY_NOTICES.txt',
      'missing the third-party notices file THIRD_PARTY_NOTICES.txt',
    ],
  },
  {
    fault: 'a dependency in the program has no notice',
    apply: (release) =>
      writeFixtureFile(
        join(release, 'bin/stendar'),
        singleExecutable({
          inputs: [...bundledInputs, `${storePackage('left-pad@1.3.0', 'left-pad')}/index.js`],
        }),
        0o755,
      ),
    failures: ['THIRD_PARTY_NOTICES.txt has no license text for left-pad 1.3.0'],
  },
  {
    fault: 'a notices section has no license text',
    apply: (release) => {
      const notices = join(release, 'THIRD_PARTY_NOTICES.txt');
      writeFileSync(notices, readFileSync(notices, 'utf8').replace('zod license text', ''));
    },
    failures: ['THIRD_PARTY_NOTICES.txt has no license text for zod 4.4.1'],
  },
  {
    fault:
      'the notices drop the licence of a shipped package that is not under the runtime licence',
    apply: (release) => {
      const { checkout } = { checkout: join(dirname(release), 'checkout') };
      fixtureNotices({
        checkout,
        release,
        bundledWorkspace: fixtureBundledWorkspace.filter(({ name }) => name !== sdkCorePackage),
      });
      clearGroupAndOtherWrite(release);
    },
    failures: [`THIRD_PARTY_NOTICES.txt has no license text for ${sdkCorePackage}`],
  },
  {
    fault: 'the notices drop the components compiled into the native addon',
    apply: (release) => {
      const notices = join(release, 'THIRD_PARTY_NOTICES.txt');
      writeFileSync(
        notices,
        readFileSync(notices, 'utf8').replaceAll(
          ', compiled into better-sqlite3-multiple-ciphers 13.0.3\n',
          '\n',
        ),
      );
    },
    failures: [
      'THIRD_PARTY_NOTICES.txt has no notice for the code compiled into better-sqlite3-multiple-ciphers 13.0.3',
    ],
  },
  {
    fault: 'a package the release leaves out of the bundle is in the program',
    apply: (release) =>
      writeFixtureFile(
        join(release, 'bin/stendar'),
        singleExecutable({
          inputs: [...bundledInputs, `${storePackage('keytar@7.9.0', 'keytar')}/index.js`],
        }),
        0o755,
      ),
    failures: [
      'THIRD_PARTY_NOTICES.txt has no license text for keytar 7.9.0',
      `the program bin/stendar holds the code of keytar, which the release leaves out of the bundle: ${bundleExternals.keytar}`,
    ],
  },
  {
    fault: 'an entry is writable by group',
    apply: (release) => chmodSync(join(release, addonPath('peer-uid')), 0o664),
    failures: [`${addonPath('peer-uid')} is writable by group or other`],
  },
  {
    fault: 'an entry is writable by other',
    apply: (release) => chmodSync(join(release, 'lib'), 0o757),
    failures: ['lib is writable by group or other'],
  },
  {
    fault: 'an entry is setuid',
    apply: (release) => chmodSync(join(release, 'bin/stendar'), 0o4755),
    failures: ['bin/stendar is setuid or setgid'],
  },
  {
    fault: 'a symbolic link points outside the top-level directory',
    apply: (release) => linkFixture('../../outside', join(release, 'lib/outside')),
    failures: [
      `lib/outside links outside ${releaseTop} to ../../outside`,
      'unexpected lib/outside',
    ],
  },
  {
    fault: 'a symbolic link has an absolute target',
    apply: (release) => linkFixture('/usr/lib', join(release, 'lib/system')),
    failures: [`lib/system links outside ${releaseTop} to /usr/lib`, 'unexpected lib/system'],
  },
];

describe('integration: release tarball contents', () => {
  it('accepts a release that ships one program with its links, its native addons and its texts', () => {
    const { workspace } = fixtureRelease();

    expect(contentFailures(packFixture(workspace))).toEqual([]);
  });

  it.each(releaseFaults)(
    'names the missing or forbidden item when $fault',
    ({ apply, failures }) => {
      const { workspace, release } = fixtureRelease();
      apply(release);

      const reported = contentFailures(packFixture(workspace));
      expect(reported.map((failure) => failure.split(releaseRemedySeparator)[0])).toEqual(failures);
      for (const failure of reported)
        expect(failure.split(releaseRemedySeparator)[1], failure).toMatch(
          /scripts\/ci\/release-(?:tarball|bundle)\.ts/,
        );
    },
  );

  it('ships a README that links to the release and manual install instructions before the local setup steps', () => {
    const { release } = fixtureRelease();
    const readme = readFileSync(join(release, 'README.md'), 'utf8');
    const steps = [
      'https://github.com/StendarCorp/Stendar/releases',
      'https://docs.stendar.com/getting-started/#1-check-the-tarball',
      'https://docs.stendar.com/getting-started/#2-unpack-and-install',
      'export PATH="$HOME/.local/bin:$PATH"',
      'stendar setup',
      'stendar daemon start',
      'stendar mcp setup claude-code',
    ];

    const positions = steps.map((step) => readme.indexOf(step));

    expect(positions.every((position) => position >= 0)).toBe(true);
    expect([...positions].sort((left, right) => left - right)).toEqual(positions);
  });

  it('writes a notices section with the license text for Node, each bundled dependency and each bundled package that is not under the runtime licence', () => {
    const { release } = fixtureRelease();
    const notices = readFileSync(join(release, 'THIRD_PARTY_NOTICES.txt'), 'utf8');

    expect(notices).toContain(
      `Component: Node.js ${nvmrcVersion}\nLicense: MIT\n\nNode.js license text`,
    );
    expect(notices).toContain(
      'Component: better-sqlite3-multiple-ciphers 13.0.3\nLicense: MIT\n\nbetter-sqlite3 license text',
    );
    expect(notices).toContain('Component: zod 4.4.1\nLicense: MIT\n\nzod license text');
    expect(notices).toContain(`Component: ${sdkCorePackage}\nLicense: Apache-2.0\n\n`);
    expect(notices).not.toContain('@stendar/control');
  });

  it('writes the recorded notice of each component compiled into the native addon', () => {
    const { release } = fixtureRelease();
    const notices = readFileSync(join(release, 'THIRD_PARTY_NOTICES.txt'), 'utf8');

    expect(notices).toContain(
      'Component: Fixture SQL engine 1.0.0, compiled into better-sqlite3-multiple-ciphers 13.0.3\nLicense: blessing\n\nfixture blessing text',
    );
    expect(notices).toContain(
      'Component: Fixture cipher 2.0.0, compiled into better-sqlite3-multiple-ciphers 13.0.3\nLicense: MIT\n\nfixture cipher license\n\nsecond paragraph',
    );
  });

  const leftPad: BundledPackage = {
    name: 'left-pad',
    version: '1.3.0',
    directory: storePackage('left-pad@1.3.0', 'left-pad'),
  };

  const withLeftPad = (
    checkout: string,
    release: string,
    files: Record<string, string>,
  ): (() => void) => {
    writeFixturePackage(
      join(checkout, leftPad.directory),
      { name: leftPad.name, version: leftPad.version, license: 'MIT' },
      files,
    );
    return () =>
      fixtureNotices({
        checkout,
        release,
        bundled: [...fixtureBundled, leftPad],
        recordedLicenses: { ...fixtureRecordedLicenses, 'left-pad@1.3.0': { license: 'MIT' } },
      });
  };

  it('writes a licence file nested inside a bundled package under its path, after the top-level licence', () => {
    const { release, checkout } = fixtureRelease();
    withLeftPad(checkout, release, {
      LICENSE: 'left-pad license text\n',
      'vendor/inner/LICENSE.txt': 'inner license text\n',
      'node_modules/nested/LICENSE': 'nested package license text\n',
    })();
    const notices = readFileSync(join(release, 'THIRD_PARTY_NOTICES.txt'), 'utf8');

    expect(notices).toContain(
      'Component: left-pad 1.3.0\nLicense: MIT\n\nleft-pad license text\nvendor/inner/LICENSE.txt:\n\ninner license text',
    );
    expect(notices).not.toContain('nested package license text');
  });

  it('refuses to write notices for compiled code that has no recorded notice', () => {
    const { release, checkout } = fixtureRelease();
    const write = withLeftPad(checkout, release, {
      LICENSE: 'left-pad license text\n',
      'build/Release/pad.node': 'binding',
    });

    expect(write).toThrow(
      'left-pad@1.3.0 ships compiled code in build/Release/pad.node without a recorded notice for it in scripts/open-source/compiled-notices.json',
    );
  });

  it('refuses to write notices for a bundled dependency whose license file holds no text', () => {
    const { release, checkout } = fixtureRelease();
    const write = withLeftPad(checkout, release, { LICENSE: '\n' });

    expect(write).toThrow('left-pad 1.3.0 ships no license file for THIRD_PARTY_NOTICES.txt');
  });

  it('refuses to write notices for a bundled dependency without a license file', () => {
    const { release, checkout } = fixtureRelease();
    writeFixturePackage(join(checkout, leftPad.directory), {
      name: leftPad.name,
      version: leftPad.version,
    });

    expect(() =>
      fixtureNotices({ checkout, release, bundled: [...fixtureBundled, leftPad] }),
    ).toThrow('left-pad 1.3.0 ships no license file for THIRD_PARTY_NOTICES.txt');
  });

  it('refuses to write notices for a bundled dependency whose licence is not recorded', () => {
    const { release, checkout } = fixtureRelease();
    writeFixturePackage(
      join(checkout, leftPad.directory),
      { name: leftPad.name, version: leftPad.version, license: 'MIT' },
      { LICENSE: 'left-pad license text\n' },
    );

    expect(() =>
      fixtureNotices({ checkout, release, bundled: [...fixtureBundled, leftPad] }),
    ).toThrow(
      'left-pad@1.3.0 ships without a recorded licence in scripts/open-source/dependency-licenses.json',
    );
  });

  it('refuses to write notices when a package whose native addon ships declares a dependency with no notice of its own', () => {
    const { release, checkout } = fixtureRelease();
    writeFixturePackage(join(checkout, runtimePackageDirectory), {
      name: 'local-runtime',
      version: '0.0.0',
      dependencies: { [leftPad.name]: leftPad.version },
    });
    writeFixturePackage(join(checkout, runtimePackageDirectory, 'node_modules', leftPad.name), {
      name: leftPad.name,
      version: leftPad.version,
    });

    expect(() => fixtureNotices({ checkout, release })).toThrow(
      `left-pad 1.3.0, a dependency of local-runtime 0.0.0`,
    );
  });

  it('refuses to write notices when a package whose native addon ships declares a dependency that is not installed', () => {
    const { release, checkout } = fixtureRelease();
    writeFixturePackage(join(checkout, runtimePackageDirectory), {
      name: 'local-runtime',
      version: '0.0.0',
      dependencies: { [leftPad.name]: leftPad.version },
    });

    expect(() => fixtureNotices({ checkout, release })).toThrow(
      'left-pad, declared by local-runtime, is not installed',
    );
  });

  it('refuses to write notices for a bundled package that is not under the runtime licence and ships no licence text', () => {
    const { release, checkout } = fixtureRelease();
    rmSync(join(checkout, sdkCoreDirectory, 'LICENSE'));

    expect(() => fixtureNotices({ checkout, release })).toThrow(
      `${sdkCoreDirectory} is in the release program under Apache-2.0, which is not AGPL-3.0-only, and it ships no LICENSE of its own`,
    );
  });

  it('holds exactly the specified parts in the built release tarball', (context) => {
    requireLane(context, {
      lane: 'release-tarball',
      condition: existsSync(process.env.STENDAR_RELEASE_TARBALL ?? ''),
      reason: 'STENDAR_RELEASE_TARBALL names the built release tarball',
    });

    expect(
      contentFailures(String(process.env.STENDAR_RELEASE_TARBALL)),
      releaseContentRemedy,
    ).toEqual([]);
  }, 180000);
});
