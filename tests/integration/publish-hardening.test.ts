import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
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
import { parseDocument } from 'yaml';

import {
  isStendarPackageOutsideWorkspace,
  releaseContentFailures,
  releaseContentRemedy,
  releaseMcpCommands,
  releaseRemedySeparator,
} from '../../scripts/ci/release-contents.ts';
import {
  copyReleaseReadme,
  copyShippedTexts,
  publishPhonePageHash,
  pruneDeployedTree,
  readRecordedCompiledNotices,
  readRecordedLicenses,
  workspacePackageNames,
  writeThirdPartyNotices,
} from '../../scripts/ci/release-tarball.ts';
import { relativeReadmeLinks } from '../../scripts/ci/release-readme-links.ts';
import { enumerateWorkspacePackages } from '../../scripts/open-source/check-readiness-classifications.ts';
import { manifestDependencySections } from '../../scripts/security/ioc-rules.ts';
import { readModules } from '../../scripts/ci/modules.ts';
import { requireLane } from '../applicability.js';
import { matching } from '../matchers.js';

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
    for (const packagePath of ['interfaces/cli', 'ai/mcp']) {
      const manifest = readManifest(packagePath);
      expect(manifest.files, packagePath).toEqual(['dist', 'README.md']);
      expect(manifest.exports, packagePath).toEqual({
        '.': { types: './dist/index.d.ts', import: './dist/index.js' },
      });
      for (const [name, version] of dependencyEntries(manifest)) {
        expect(typeof version, `${packagePath} dependency ${name}`).toBe('string');
        if (
          isStendarPackageOutsideWorkspace(name, workspaceNames) ||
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
  const workspaceNames = workspacePackageNames(root);
  return names.filter((name) => isStendarPackageOutsideWorkspace(name, workspaceNames));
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
const lockfile = parseDocument(readFileSync(join(root, 'pnpm-lock.yaml'), 'utf8'));

function lockedRuntimeVersion(name: string): string {
  const reference: unknown = lockfile.getIn([
    'importers',
    localRuntimePath,
    'dependencies',
    name,
    'version',
  ]);
  const version = typeof reference === 'string' ? reference.split('(', 1)[0] : undefined;
  if (!version || !lockfile.hasIn(['packages', `${name}@${version}`])) {
    throw new Error(`pnpm-lock.yaml must resolve ${localRuntimePath}'s dependency on ${name}`);
  }
  return version;
}

const bindingVersion = lockedRuntimeVersion('better-sqlite3-multiple-ciphers');
const zodVersion = lockedRuntimeVersion('zod');
const releaseTop = 'stendar-0.1.0-beta.1';
const releaseTarballName = `${releaseTop}-linux-x64.tar.gz`;
const releaseScratch: string[] = [];

afterEach(() => {
  for (const directory of releaseScratch.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

const contentFailures = (tarballPath: string): readonly string[] =>
  releaseContentFailures({
    tarballPath,
    nodeVersion: nvmrcVersion,
    repositoryRoot: root,
    readmeFile: join(root, 'README.md'),
    workspacePackageNames: workspacePackageNames(root),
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

const store = 'lib/cli/node_modules/.pnpm';
const runtimeModules = `${store}/local-runtime@file/node_modules`;
const runtimeDirectory = `${runtimeModules}/local-runtime`;
const controlDirectory = `${store}/@stendar+control@file/node_modules/@stendar/control`;
const bindingDirectory = `${store}/better-sqlite3-multiple-ciphers@${bindingVersion}/node_modules/better-sqlite3-multiple-ciphers`;
const zodDirectory = `${store}/zod@${zodVersion}/node_modules/zod`;
const wrongBindingVersion = '0.0.0';
const sdkCoreDirectory = `${store}/@stendar+core@file/node_modules/@stendar/core`;
const sdkCoreLicense = readFileSync(join(root, 'sdk/core/LICENSE'), 'utf8');

const clearGroupAndOtherWrite = (directory: string): void => {
  chmodSync(directory, 0o755);
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) clearGroupAndOtherWrite(path);
    if (entry.isFile()) chmodSync(path, statSync(path).mode & 0o755);
  }
};

const fixtureRelease = (): { readonly workspace: string; readonly release: string } => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'stendar-release-contents-')));
  releaseScratch.push(workspace);
  const release = join(workspace, releaseTop);
  writeFixtureFile(
    join(release, 'node/bin/node'),
    `#!/bin/sh\nprintf 'v${nvmrcVersion}\\n'\n`,
    0o755,
  );
  writeFixtureFile(join(release, 'node/LICENSE'), 'Node.js license text\n');
  writeFixtureFile(join(release, 'bin/stendar'), '#!/bin/sh\n', 0o755);
  writeFixtureFile(join(release, 'bin/stendar-mcp-http'), '#!/bin/sh\n', 0o755);
  writeFixtureFile(join(release, 'bin/stendar-mcp-stdio'), '#!/bin/sh\n', 0o755);
  writeFixturePackage(join(release, 'lib/cli'), { name: '@stendar/cli' }, { 'dist/cli.js': '' });
  writeFixturePackage(
    join(release, 'lib/mcp'),
    {
      name: '@stendar/mcp',
      bin: {
        'stendar-mcp-stdio': './dist/bin/stdio.js',
        'stendar-mcp-http': './dist/bin/streamable-http.js',
      },
    },
    { 'dist/bin/stdio.js': '' },
  );
  writeFixturePackage(
    join(release, runtimeDirectory),
    {
      name: 'local-runtime',
      dependencies: {
        '@stendar/control': 'workspace:*',
        'better-sqlite3-multiple-ciphers': bindingVersion,
        zod: zodVersion,
      },
    },
    {
      '.generated/registration-inventory.json': '{"packages":[]}\n',
      'dist/native/peer-uid.node': 'account check',
    },
  );
  writeFixturePackage(
    join(release, controlDirectory),
    { name: '@stendar/control' },
    {
      'dist/identity/common-passwords.password-list': 'password\n',
      'tests/identity.test.ts': '',
    },
  );
  writeFixturePackage(
    join(release, bindingDirectory),
    { name: 'better-sqlite3-multiple-ciphers', version: bindingVersion, license: 'MIT' },
    {
      LICENSE: 'better-sqlite3 license text\n',
      'build/Release/better_sqlite3.node': 'binding',
      'build/Release/test_extension.node': 'test extension',
      'build/Release/obj.target/better_sqlite3.node': 'second binding',
      'build/Release/sqlite3.a': 'archive',
      'build/Makefile': 'all:\n',
      'prebuilds/linux-x64/better_sqlite3.node': 'prebuilt',
    },
  );
  writeFixturePackage(
    join(release, sdkCoreDirectory),
    { name: '@stendar/core', license: 'Apache-2.0' },
    { LICENSE: sdkCoreLicense, 'dist/index.js': '' },
  );
  writeFixturePackage(
    join(release, zodDirectory),
    { name: 'zod', version: zodVersion, license: 'MIT' },
    { LICENSE: 'zod license text\n', 'index.js': '', 'src/tests/parse.test.ts': '' },
  );
  linkFixture(
    posix.relative('lib/cli/node_modules', runtimeDirectory),
    join(release, 'lib/cli/node_modules/local-runtime'),
  );
  linkFixture(
    '../../../@stendar+control@file/node_modules/@stendar/control',
    join(release, runtimeModules, '@stendar/control'),
  );
  linkFixture(
    posix.relative(runtimeModules, bindingDirectory),
    join(release, runtimeModules, 'better-sqlite3-multiple-ciphers'),
  );
  linkFixture(posix.relative(runtimeModules, zodDirectory), join(release, runtimeModules, 'zod'));
  pruneDeployedTree(join(release, 'lib'));
  const pageBuild = join(workspace, 'checkout');
  writeFixtureFile(
    join(pageBuild, 'apps/phone-page/dist/page.sha256'),
    `${createHash('sha256').update('the phone page').digest('hex')}\n`,
  );
  publishPhonePageHash({
    repositoryRoot: pageBuild,
    releaseRoot: release,
    outputDirectory: workspace,
    topLevel: releaseTop,
  });
  copyShippedTexts({ repositoryRoot: root, releaseRoot: release });
  copyReleaseReadme({ repositoryRoot: root, releaseRoot: release });
  writeThirdPartyNotices({
    releaseRoot: release,
    nodeVersion: nvmrcVersion,
    workspaceNames: workspacePackageNames(root),
    recordedLicenses: readRecordedLicenses(root),
    compiledNotices: readRecordedCompiledNotices(root),
  });
  clearGroupAndOtherWrite(release);
  return { workspace, release };
};

const packFixture = (workspace: string): string => {
  const tarballPath = join(workspace, releaseTarballName);
  execFileSync('tar', ['-czf', tarballPath, '-C', workspace, releaseTop], {
    env: { PATH: process.env.PATH, COPYFILE_DISABLE: '1' },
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
    fault: 'the bundled Node binary is missing',
    apply: (release) => rmSync(join(release, 'node/bin/node')),
    failures: ['missing the bundled Node binary node/bin/node'],
  },
  {
    fault: 'the bundled Node is not the .nvmrc version',
    apply: (release) =>
      writeFixtureFile(join(release, 'node/bin/node'), "#!/bin/sh\nprintf 'v0.0.1\\n'\n", 0o755),
    failures: [`node/bin/node reports v0.0.1, not the .nvmrc version v${nvmrcVersion}`],
  },
  {
    fault: 'a launcher is missing',
    apply: (release) => rmSync(join(release, 'bin/stendar-mcp-stdio')),
    failures: ['missing the launcher bin/stendar-mcp-stdio'],
  },
  {
    fault: 'a shipped SDK package lacks its own licence',
    apply: (release) => rmSync(join(release, sdkCoreDirectory, 'LICENSE')),
    failures: [`${sdkCoreDirectory} ships @stendar/core without its LICENSE`],
  },
  {
    fault: 'a shipped SDK package carries another licence',
    apply: (release) =>
      writeFixtureFile(join(release, sdkCoreDirectory, 'LICENSE'), 'MIT License\n'),
    failures: [
      `${sdkCoreDirectory}/LICENSE differs from the repository's licence for @stendar/core`,
    ],
  },
  {
    fault: 'the phone page SHA-256 is missing',
    apply: (release) => rmSync(join(release, 'lib/cli/phone-page.sha256')),
    failures: ['missing the phone page SHA-256 lib/cli/phone-page.sha256'],
  },
  {
    fault: 'the phone page SHA-256 holds something else',
    apply: (release) =>
      writeFixtureFile(join(release, 'lib/cli/phone-page.sha256'), 'not a SHA-256\n'),
    failures: ['lib/cli/phone-page.sha256 does not hold one lowercase SHA-256 and a newline'],
  },
  {
    fault: 'the MCP package is missing',
    apply: (release) => rmSync(join(release, 'lib/mcp/package.json')),
    failures: ['missing the deployed package @stendar/mcp at lib/mcp'],
  },
  {
    fault: 'the CLI cannot resolve the local runtime',
    apply: (release) => rmSync(join(release, 'lib/cli/node_modules/local-runtime')),
    failures: ['missing the deployed package local-runtime resolved from lib/cli'],
  },
  {
    fault: 'the registration inventory is missing',
    apply: (release) =>
      rmSync(join(release, runtimeDirectory, '.generated/registration-inventory.json')),
    failures: [
      'missing the registration inventory local-runtime/.generated/registration-inventory.json',
    ],
  },
  {
    fault: 'the password list is missing',
    apply: (release) =>
      rmSync(join(release, controlDirectory, 'dist/identity/common-passwords.password-list')),
    failures: [
      'missing the password list @stendar/control/dist/identity/common-passwords.password-list',
    ],
  },
  {
    fault: 'the licence text is missing',
    apply: (release) => rmSync(join(release, 'LICENSE')),
    failures: ['missing the shipped text LICENSE'],
  },
  {
    fault: 'the licence text differs from the repository text',
    apply: (release) => appendFileSync(join(release, 'LICENSE'), 'x'),
    failures: ["LICENSE differs from the repository's LICENSE"],
  },
  {
    fault: 'the additional permission is missing',
    apply: (release) => rmSync(join(release, 'LICENSE-ADDITIONAL-PERMISSION')),
    failures: ['missing the shipped text LICENSE-ADDITIONAL-PERMISSION'],
  },
  {
    fault: 'the additional permission differs from the repository text',
    apply: (release) => appendFileSync(join(release, 'LICENSE-ADDITIONAL-PERMISSION'), 'x'),
    failures: [
      "LICENSE-ADDITIONAL-PERMISSION differs from the repository's LICENSE-ADDITIONAL-PERMISSION",
    ],
  },
  {
    fault: 'the README is missing',
    apply: (release) => rmSync(join(release, 'README.md')),
    failures: ['missing the release README README.md'],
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
    fault: 'a shipped package README links a path that the release does not ship',
    apply: (release) => {
      writeFixtureFile(
        join(release, 'lib/mcp/README.md'),
        '# MCP\n\n[licence](../../LICENSE)\n\n[security](../../SECURITY.md)\n',
      );
      writeFixtureFile(join(release, sdkCoreDirectory, 'README.md'), '[licence](/LICENSE)\n');
    },
    failures: [
      'lib/mcp/README.md line 5 links ../../SECURITY.md, a path that the release does not ship',
      `${sdkCoreDirectory}/README.md line 1 links /LICENSE from the filesystem root, which a reader of the release cannot resolve`,
    ],
  },

  {
    fault: 'the notices file is missing',
    apply: (release) => rmSync(join(release, 'THIRD_PARTY_NOTICES.txt')),
    failures: ['missing the third-party notices file THIRD_PARTY_NOTICES.txt'],
  },
  {
    fault: 'a shipped dependency has no notice',
    apply: (release) =>
      writeFixturePackage(join(release, `${store}/left-pad@1.3.0/node_modules/left-pad`), {
        name: 'left-pad',
        version: '1.3.0',
      }),
    failures: ['THIRD_PARTY_NOTICES.txt has no license text for left-pad 1.3.0'],
  },
  {
    fault: 'a retired @stendar package ships',
    apply: (release) =>
      writeFixturePackage(
        join(release, `${store}/wallet-core@file/node_modules/@stendar/wallet-core`),
        { name: '@stendar/wallet-core', version: '0.0.0' },
      ),
    failures: [
      'THIRD_PARTY_NOTICES.txt has no license text for @stendar/wallet-core 0.0.0',
      `forbidden @stendar/wallet-core at ${store}/wallet-core@file/node_modules/@stendar/wallet-core: no workspace package has that name`,
    ],
  },
  {
    fault: 'a retired unscoped Stendar package ships',
    apply: (release) =>
      writeFixturePackage(join(release, `${store}/stendar-relay@file/node_modules/stendar-relay`), {
        name: 'stendar-relay',
        version: '0.0.0',
      }),
    failures: [
      'THIRD_PARTY_NOTICES.txt has no license text for stendar-relay 0.0.0',
      `forbidden stendar-relay at ${store}/stendar-relay@file/node_modules/stendar-relay: no workspace package has that name`,
    ],
  },
  {
    fault: 'the verification venue ships',
    apply: (release) =>
      writeFixtureFile(join(release, 'lib/cli/node_modules/verification-venue/index.js'), ''),
    failures: [
      'forbidden verification venue lib/cli/node_modules/verification-venue',
      'forbidden verification venue lib/cli/node_modules/verification-venue/index.js',
    ],
  },
  {
    fault: 'keytar ships',
    apply: (release) => writeFixtureFile(join(release, `${store}/keytar@7.9.0/index.js`), ''),
    failures: [
      `forbidden keytar ${store}/keytar@7.9.0`,
      `forbidden keytar ${store}/keytar@7.9.0/index.js`,
    ],
  },
  {
    fault: 'an unlisted launcher ships',
    apply: (release) => writeFixtureFile(join(release, 'bin/stendar-extra'), '#!/bin/sh\n', 0o755),
    failures: ['unlisted launcher bin/stendar-extra'],
  },
  {
    fault: 'the MCP package declares an unlisted command',
    apply: (release) =>
      writeFixturePackage(join(release, 'lib/mcp'), {
        name: '@stendar/mcp',
        bin: {
          'stendar-mcp-stdio': './dist/bin/stdio.js',
          'stendar-mcp-http': './dist/bin/streamable-http.js',
          'stendar-mcp-extra': './dist/bin/extra.js',
        },
      }),
    failures: [
      'lib/mcp/package.json declares the commands [stendar-mcp-extra, stendar-mcp-http, stendar-mcp-stdio], not exactly [stendar-mcp-http, stendar-mcp-stdio]',
    ],
  },
  {
    fault: 'a test file ships',
    apply: (release) => writeFixtureFile(join(release, 'lib/cli/dist/cli.test.js'), ''),
    failures: ['forbidden test file lib/cli/dist/cli.test.js'],
  },
  {
    fault: 'an entry is writable by group',
    apply: (release) => chmodSync(join(release, 'lib/cli/dist/cli.js'), 0o664),
    failures: ['lib/cli/dist/cli.js is writable by group or other'],
  },
  {
    fault: 'an entry is writable by other',
    apply: (release) => chmodSync(join(release, 'lib/cli/dist'), 0o757),
    failures: ['lib/cli/dist is writable by group or other'],
  },
  {
    fault: 'an entry is setuid',
    apply: (release) => chmodSync(join(release, 'bin/stendar'), 0o4755),
    failures: ['bin/stendar is setuid or setgid'],
  },
  {
    fault: 'a symbolic link points outside the top-level directory',
    apply: (release) =>
      linkFixture('../../../../outside', join(release, 'lib/cli/node_modules/outside')),
    failures: [`lib/cli/node_modules/outside links outside ${releaseTop} to ../../../../outside`],
  },
  {
    fault: 'a symbolic link escapes through another link inside the top-level directory',
    apply: (release) => {
      linkFixture('..', join(release, 'lib/cli/up'));
      linkFixture('up/../..', join(release, 'lib/cli/escape'));
    },
    failures: [`lib/cli/escape links outside ${releaseTop} to up/../..`],
  },
  {
    fault: 'a notices section has no license text',
    apply: (release) => {
      const notices = join(release, 'THIRD_PARTY_NOTICES.txt');
      writeFileSync(notices, readFileSync(notices, 'utf8').replace('zod license text', ''));
    },
    failures: [`THIRD_PARTY_NOTICES.txt has no license text for zod ${zodVersion}`],
  },
  {
    fault: 'the notices drop the components compiled into the native module',
    apply: (release) => {
      const notices = join(release, 'THIRD_PARTY_NOTICES.txt');
      writeFileSync(
        notices,
        readFileSync(notices, 'utf8').replaceAll(
          `, compiled into better-sqlite3-multiple-ciphers ${bindingVersion}\n`,
          '\n',
        ),
      );
    },
    failures: [
      `THIRD_PARTY_NOTICES.txt has no notice for the code compiled into better-sqlite3-multiple-ciphers ${bindingVersion}`,
    ],
  },
  {
    fault: 'a symbolic link has an absolute target',
    apply: (release) => linkFixture('/usr/lib', join(release, 'lib/cli/node_modules/system')),
    failures: [`lib/cli/node_modules/system links outside ${releaseTop} to /usr/lib`],
  },
  {
    fault: 'a second native module ships',
    apply: (release) =>
      writeFixtureFile(join(release, bindingDirectory, 'build/Release/test_extension.node'), ''),
    failures: [
      `forbidden native module ${bindingDirectory}/build/Release/test_extension.node; only better-sqlite3-multiple-ciphers and the local-runtime account check ship native code`,
    ],
  },
  {
    fault: 'the local runtime ships a second native module',
    apply: (release) =>
      writeFixtureFile(join(release, runtimeDirectory, 'dist/native/other.node'), ''),
    failures: [
      `forbidden native module ${runtimeDirectory}/dist/native/other.node; only better-sqlite3-multiple-ciphers and the local-runtime account check ship native code`,
    ],
  },
  {
    fault: 'the account check is missing',
    apply: (release) => rmSync(join(release, runtimeDirectory, 'dist/native/peer-uid.node')),
    failures: ['missing the local-runtime account check dist/native/peer-uid.node'],
  },
  {
    fault: 'the native module prebuilds ship',
    apply: (release) => makeFixtureDirectory(join(release, bindingDirectory, 'prebuilds')),
    failures: ['forbidden better-sqlite3-multiple-ciphers prebuilds directory'],
  },
  {
    fault: 'the source-built native module is missing',
    apply: (release) =>
      rmSync(join(release, bindingDirectory, 'build/Release/better_sqlite3.node')),
    failures: [
      'missing the better-sqlite3-multiple-ciphers native module build/Release/better_sqlite3.node',
    ],
  },
  {
    fault: 'the native module is not the locked version',
    apply: (release) =>
      writeFixturePackage(join(release, bindingDirectory), {
        name: 'better-sqlite3-multiple-ciphers',
        version: wrongBindingVersion,
        license: 'MIT',
      }),
    failures: [
      `better-sqlite3-multiple-ciphers ${wrongBindingVersion} is not the locked version ${bindingVersion}`,
      `THIRD_PARTY_NOTICES.txt has no license text for better-sqlite3-multiple-ciphers ${wrongBindingVersion}`,
      `THIRD_PARTY_NOTICES.txt has no notice for the code compiled into better-sqlite3-multiple-ciphers ${wrongBindingVersion}`,
    ],
  },
];

describe('integration: release tarball contents', () => {
  it('accepts a release whose build pruned test files and native build output and wrote the licence and notices', () => {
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
          /scripts\/ci\/release-tarball\.ts/,
        );
    },
  );

  it('ships a README that repeats the attestation check, install, PATH, setup, daemon start, and AI client steps in that order', () => {
    const { release } = fixtureRelease();
    const readme = readFileSync(join(release, 'README.md'), 'utf8');
    const steps = [
      'version=',
      'gh attestation verify "stendar-${version}-linux-x64.tar.gz" --repo StendarCorp/Stendar',
      'tar -xzf "stendar-${version}-linux-x64.tar.gz"',
      '"./stendar-${version}/bin/stendar" install',
      'export PATH="$HOME/.local/bin:$PATH"',
      'stendar setup',
      'stendar daemon start',
      'stendar mcp setup claude-code',
    ];

    const positions = steps.map((step) => readme.indexOf(step));

    expect(positions.every((position) => position >= 0)).toBe(true);
    expect([...positions].sort((left, right) => left - right)).toEqual(positions);
  });

  it('prunes test files and native build leftovers and keeps the runtime files', () => {
    const { release } = fixtureRelease();

    expect(existsSync(join(release, zodDirectory, 'index.js'))).toBe(true);
    expect(existsSync(join(release, zodDirectory, 'src/tests/parse.test.ts'))).toBe(false);
    expect(existsSync(join(release, controlDirectory, 'tests/identity.test.ts'))).toBe(false);
    expect(readdirSync(join(release, bindingDirectory, 'build'), { recursive: true })).toEqual([
      'Release',
      join('Release', 'better_sqlite3.node'),
    ]);
    expect(existsSync(join(release, bindingDirectory, 'prebuilds'))).toBe(false);
  });

  it('writes no notices section for a license file that holds no text', () => {
    const { release } = fixtureRelease();
    writeFixturePackage(
      join(release, `${store}/left-pad@1.3.0/node_modules/left-pad`),
      { name: 'left-pad', version: '1.3.0' },
      { LICENSE: '\n' },
    );

    expect(() =>
      writeThirdPartyNotices({
        releaseRoot: release,
        nodeVersion: nvmrcVersion,
        workspaceNames: workspacePackageNames(root),
        recordedLicenses: readRecordedLicenses(root),
        compiledNotices: readRecordedCompiledNotices(root),
      }),
    ).toThrow('left-pad 1.3.0 ships no license file for THIRD_PARTY_NOTICES.txt');
  });

  it('writes license text for Node and each fixture dependency at its locked runtime version', () => {
    const { release } = fixtureRelease();
    const notices = readFileSync(join(release, 'THIRD_PARTY_NOTICES.txt'), 'utf8');

    expect(notices).toContain(
      `Component: Node.js ${nvmrcVersion}\nLicense: MIT\n\nNode.js license text`,
    );
    expect(notices).toContain(
      `Component: better-sqlite3-multiple-ciphers ${bindingVersion}\nLicense: MIT\n\nbetter-sqlite3 license text`,
    );
    expect(notices).toContain(`Component: zod ${zodVersion}\nLicense: MIT\n\nzod license text`);
    expect(notices).not.toContain('@stendar/control');
    expect(notices).not.toContain('local-runtime');
  });

  it('writes the recorded notice of each component compiled into the native module', () => {
    const { release } = fixtureRelease();
    const notices = readFileSync(join(release, 'THIRD_PARTY_NOTICES.txt'), 'utf8');

    expect(notices).toContain(
      `Component: SQLite 3.53.4, compiled into better-sqlite3-multiple-ciphers ${bindingVersion}\nLicense: blessing\n\nThe author disclaims copyright to this source code.`,
    );
    expect(notices).toContain(
      `Component: SQLite3 Multiple Ciphers 2.4.0, compiled into better-sqlite3-multiple-ciphers ${bindingVersion}\nLicense: MIT\n\nMIT License\n\nCopyright (c) 2019-2026 Ulrich Telle`,
    );
  });

  const leftPad = (release: string, files: Record<string, string>) =>
    writeFixturePackage(
      join(release, `${store}/left-pad@1.3.0/node_modules/left-pad`),
      { name: 'left-pad', version: '1.3.0', license: 'MIT' },
      files,
    );

  const noticesWith = (release: string) =>
    writeThirdPartyNotices({
      releaseRoot: release,
      nodeVersion: nvmrcVersion,
      workspaceNames: workspacePackageNames(root),
      recordedLicenses: { ...readRecordedLicenses(root), 'left-pad@1.3.0': { license: 'MIT' } },
      compiledNotices: readRecordedCompiledNotices(root),
    });

  it('writes a licence file nested inside a shipped package under its path, after the top-level licence', () => {
    const { release } = fixtureRelease();
    leftPad(release, {
      LICENSE: 'left-pad license text\n',
      'vendor/inner/LICENSE.txt': 'inner license text\n',
      'node_modules/nested/LICENSE': 'nested package license text\n',
    });
    noticesWith(release);
    const notices = readFileSync(join(release, 'THIRD_PARTY_NOTICES.txt'), 'utf8');

    expect(notices).toContain(
      'Component: left-pad 1.3.0\nLicense: MIT\n\nleft-pad license text\nvendor/inner/LICENSE.txt:\n\ninner license text',
    );
    expect(notices).not.toContain('nested package license text');
  });

  it('refuses to write notices for compiled code that has no recorded notice', () => {
    const { release } = fixtureRelease();
    leftPad(release, { LICENSE: 'left-pad license text\n', 'build/Release/pad.node': 'binding' });

    expect(() => noticesWith(release)).toThrow(
      'left-pad@1.3.0 ships compiled code in build/Release/pad.node without a recorded notice for it in scripts/open-source/compiled-notices.json',
    );
  });

  it('refuses to write notices for a shipped dependency without a license file', () => {
    const { release } = fixtureRelease();
    writeFixturePackage(join(release, `${store}/left-pad@1.3.0/node_modules/left-pad`), {
      name: 'left-pad',
      version: '1.3.0',
    });

    expect(() =>
      writeThirdPartyNotices({
        releaseRoot: release,
        nodeVersion: nvmrcVersion,
        workspaceNames: workspacePackageNames(root),
        recordedLicenses: readRecordedLicenses(root),
        compiledNotices: readRecordedCompiledNotices(root),
      }),
    ).toThrow('left-pad 1.3.0 ships no license file for THIRD_PARTY_NOTICES.txt');
  });

  it('refuses to write notices for a shipped dependency whose licence is not recorded', () => {
    const { release } = fixtureRelease();
    writeFixturePackage(
      join(release, `${store}/left-pad@1.3.0/node_modules/left-pad`),
      { name: 'left-pad', version: '1.3.0', license: 'MIT' },
      { LICENSE: 'left-pad license text\n' },
    );

    expect(() =>
      writeThirdPartyNotices({
        releaseRoot: release,
        nodeVersion: nvmrcVersion,
        workspaceNames: workspacePackageNames(root),
        recordedLicenses: readRecordedLicenses(root),
        compiledNotices: readRecordedCompiledNotices(root),
      }),
    ).toThrow(
      'left-pad@1.3.0 ships without a recorded licence in scripts/open-source/dependency-licenses.json',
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
