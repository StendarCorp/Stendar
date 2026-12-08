import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  createReadStream,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  mkdtempSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import { Schema } from 'effect';

import {
  compiledNoticesPath,
  licenseTexts,
  packageFiles,
  readCompiledNotices,
  readRecord,
  recordPath,
  shippedTexts,
} from '../open-source/check-licenses.ts';
import type { PackageFile } from '../open-source/check-licenses.ts';
import { enumerateWorkspacePackages } from '../open-source/check-readiness-classifications.ts';
import { releaseInstallScript, releaseInstallScriptName } from './release-install-script.ts';
import {
  releaseChannels,
  releaseTarballName,
  releaseTopLevel,
  releaseVersion,
  type ReleaseChannel,
} from './release-plan.ts';
import { nodeArtifact, type NodeArtifact } from '../security/node-artifact.ts';
import { testCandidate } from '../security/check-test-discovery.ts';

export type { NodeArtifact } from '../security/node-artifact.ts';

interface PackageManifest {
  readonly name?: unknown;
  readonly version?: unknown;
}

export type RecordedLicenses = Readonly<Record<string, { readonly license: string } | undefined>>;

export type CompiledNotices = Readonly<
  Record<
    string,
    | {
        readonly binary: string;
        readonly components: readonly {
          readonly component: string;
          readonly license: string;
          readonly text: readonly string[];
        }[];
      }
    | undefined
  >
>;

const recordedLicensesSchema = Schema.Record(
  Schema.String,
  Schema.Struct({ license: Schema.String }),
);

const compiledNoticesSchema = Schema.Record(
  Schema.String,
  Schema.Struct({
    binary: Schema.String,
    components: Schema.Array(
      Schema.Struct({
        component: Schema.String,
        license: Schema.String,
        text: Schema.Array(Schema.String),
      }),
    ),
  }),
);

export interface ReleaseTarball {
  readonly version: string;
  readonly tarball: string;
  readonly tarballPath: string;
  readonly digest: string;
  readonly phonePage: PhonePageHash;
}

export interface PhonePageHash {
  readonly pageSha256: string;
  readonly file: string;
}

const packageNameSchema = Schema.Struct({ name: Schema.String });
const packageManifestSchema = Schema.Struct({
  name: Schema.optionalKey(Schema.Unknown),
  version: Schema.optionalKey(Schema.Unknown),
});

const exitStatus = (cause: unknown): unknown =>
  typeof cause === 'object' && cause !== null && 'status' in cause ? cause.status : undefined;

const noticesFile = 'THIRD_PARTY_NOTICES.txt';
const readmeSource = 'README.md';
const noticeSeparator = '='.repeat(80);

const gitOutput = (repositoryRoot: string, args: readonly string[]): string =>
  execFileSync('git', args, { cwd: repositoryRoot, encoding: 'utf8' }).trim();

const containsCommit = (repositoryRoot: string, commit: string, ref: string): boolean => {
  try {
    execFileSync('git', ['merge-base', '--is-ancestor', commit, ref], {
      cwd: repositoryRoot,
      stdio: 'ignore',
    });
    return true;
  } catch (cause) {
    if (exitStatus(cause) === 1) return false;
    throw cause;
  }
};

export function confirmReleaseCommit({
  repositoryRoot,
  commit,
}: {
  readonly repositoryRoot: string;
  readonly commit: string;
}): void {
  if (!/^[0-9a-f]{40}$/.test(commit)) {
    throw new Error(
      'the release commit must be a full 40-character lowercase commit SHA. Pass --commit "$(git rev-parse HEAD)" rather than a branch, tag or short SHA.',
    );
  }
  const head = gitOutput(repositoryRoot, ['rev-parse', 'HEAD']);
  if (head !== commit) {
    throw new Error(
      `the checkout is at ${head}, not the release commit ${commit}. Check out ${commit} and build from there.`,
    );
  }
  if (!containsCommit(repositoryRoot, commit, 'refs/remotes/origin/main')) {
    throw new Error(
      `release commit ${commit} is not on origin/main. Merge the change to main first and release a commit from main; fetch origin/main if it is stale.`,
    );
  }
  if (gitOutput(repositoryRoot, ['status', '--porcelain']).length > 0) {
    throw new Error(
      'the release checkout has uncommitted changes. Commit and merge them, or build from a clean checkout of the release commit.',
    );
  }
}

const sha256Of = async (file: string): Promise<string> => {
  const hash = createHash('sha256');
  const chunks: AsyncIterable<unknown> = createReadStream(file);
  for await (const chunk of chunks) hash.update(Buffer.isBuffer(chunk) ? chunk : String(chunk));
  return hash.digest('hex');
};

export async function acquireNode({
  artifact,
  directory,
  download,
}: {
  readonly artifact: NodeArtifact;
  readonly directory: string;
  readonly download: (url: string, destination: string) => void | Promise<void>;
}): Promise<void> {
  const downloads = mkdtempSync(join(tmpdir(), 'stendar-node-download-'));
  try {
    const archivePath = join(downloads, artifact.archive);
    await download(artifact.url, archivePath);
    if ((await sha256Of(archivePath)) !== artifact.sha256) {
      throw new Error(
        `${artifact.archive} does not match the SHA-256 in scripts/security/node-artifacts.json. Do not ship it or copy its digest into the manifest: download it again, and if the digest still differs, compare it with the SHASUMS256.txt that Node.js signs before changing the pinned artifact in a reviewed change.`,
      );
    }
    mkdirSync(directory, { recursive: true });
    execFileSync('tar', [
      '-xJf',
      archivePath,
      '-C',
      directory,
      '--strip-components=1',
      `${artifact.root}/bin/node`,
      `${artifact.root}/LICENSE`,
    ]);
  } finally {
    rmSync(downloads, { recursive: true, force: true });
  }
}
const launcherEntries: Readonly<Record<string, string>> = {
  stendar: 'lib/cli/dist/bin/stendar.js',
  'stendar-mcp-http': 'lib/mcp/dist/bin/streamable-http.js',
  'stendar-mcp-stdio': 'lib/mcp/dist/bin/stdio.js',
};

const launcherScript = (entry: string): string =>
  [
    '#!/bin/sh',
    'set -eu',
    'launcher=$(readlink -f -- "$0")',
    'release=$(dirname -- "$(dirname -- "$launcher")")',
    `exec "$release/node/bin/node" "$release/${entry}" "$@"`,
    '',
  ].join('\n');

export function writeLaunchers(releaseRoot: string): void {
  const binDirectory = join(releaseRoot, 'bin');
  mkdirSync(binDirectory, { recursive: true });
  for (const [name, entry] of Object.entries(launcherEntries)) {
    const launcher = join(binDirectory, name);
    writeFileSync(launcher, launcherScript(entry), { mode: 0o755 });
    chmodSync(launcher, 0o755);
  }
}

export function workspacePackageNames(repositoryRoot: string): Set<string> {
  const workspaceYaml = readFileSync(join(repositoryRoot, 'pnpm-workspace.yaml'), 'utf8');
  const directories: readonly string[] = [
    '.',
    ...enumerateWorkspacePackages(repositoryRoot, workspaceYaml),
  ];
  return new Set(
    directories.map(
      (directory) =>
        Schema.decodeUnknownSync(packageNameSchema)(
          JSON.parse(readFileSync(join(repositoryRoot, directory, 'package.json'), 'utf8')),
        ).name,
    ),
  );
}

interface DirectoryEntry {
  readonly name: string;
  readonly path: string;
  readonly stats: ReturnType<typeof lstatSync> & object;
}

const directoryEntries = (directory: string): DirectoryEntry[] =>
  readdirSync(directory).map((name) => {
    const path = join(directory, name);
    return { name, path, stats: lstatSync(path) };
  });

const walk = (directory: string, visit: (entry: DirectoryEntry) => void): void => {
  for (const entry of directoryEntries(directory)) {
    visit(entry);
    if (entry.stats.isDirectory()) walk(entry.path, visit);
  }
};

const isPackageRoot = (directory: string): boolean => {
  const parent = dirname(directory);
  const owner = basename(parent).startsWith('@') ? dirname(parent) : parent;
  return (
    basename(owner) === 'node_modules' &&
    !basename(directory).startsWith('.') &&
    existsSync(join(directory, 'package.json')) &&
    lstatSync(join(directory, 'package.json')).isFile()
  );
};

const packageDirectories = (root: string): string[] => {
  const directories: string[] = [];
  walk(root, ({ path, stats }) => {
    if (stats.isDirectory() && isPackageRoot(path)) directories.push(path);
  });
  return directories.sort();
};

const nativeModuleFile = join('build', 'Release', 'better_sqlite3.node');

const pruneNativeBuild = (directory: string): void => {
  rmSync(join(directory, 'prebuilds'), { recursive: true, force: true });
  const binding = join(directory, nativeModuleFile);
  if (!existsSync(binding)) {
    throw new Error(
      `${directory} has no ${nativeModuleFile} built from source. Run pnpm install on the release platform and make the better-sqlite3-multiple-ciphers build succeed (pnpm-workspace.yaml allows it); do not ship a prebuilt binary.`,
    );
  }
  const kept = mkdtempSync(join(directory, '.binding-'));
  renameSync(binding, join(kept, 'better_sqlite3.node'));
  rmSync(join(directory, 'build'), { recursive: true, force: true });
  mkdirSync(join(directory, 'build', 'Release'), { recursive: true });
  renameSync(join(kept, 'better_sqlite3.node'), binding);
  rmSync(kept, { recursive: true, force: true });
};

export function pruneDeployedTree(root: string): void {
  const testFiles: string[] = [];
  walk(root, ({ path, stats }) => {
    if (!stats.isDirectory() && testCandidate.test(path)) testFiles.push(path);
  });
  for (const file of testFiles) rmSync(file, { force: true });
  for (const directory of packageDirectories(root)) {
    if (basename(directory) === 'better-sqlite3-multiple-ciphers') pruneNativeBuild(directory);
  }
}

const noticeSection = (component: string, license: string, texts: readonly string[]): string =>
  [noticeSeparator, `Component: ${component}`, `License: ${license}`, '', ...texts, ''].join('\n');

const compiledSections = ({
  manifest,
  files,
  compiledNotices,
}: {
  readonly manifest: PackageManifest;
  readonly files: readonly PackageFile[];
  readonly compiledNotices: CompiledNotices;
}): string[] => {
  const binaries = files.filter(({ name }) => name.endsWith('.node'));
  if (binaries.length === 0) return [];
  const key = `${String(manifest.name)}@${String(manifest.version)}`;
  const recorded = compiledNotices[key];
  const binaryPaths = binaries.map(({ relativePath }) => relativePath);
  if (recorded === undefined || !binaryPaths.includes(recorded.binary)) {
    throw new Error(
      `${key} ships compiled code in ${binaryPaths.join(', ')} without a recorded notice for it in ${compiledNoticesPath}. Read the licence headers of the source that builds it and record each component with its licence text; do not ship it without a notice.`,
    );
  }
  return recorded.components.map((component) =>
    noticeSection(
      `${component.component}, compiled into ${String(manifest.name)} ${String(manifest.version)}`,
      component.license,
      [component.text.join('\n')],
    ),
  );
};

export function writeThirdPartyNotices({
  releaseRoot,
  nodeVersion,
  workspaceNames,
  recordedLicenses,
  compiledNotices,
}: {
  readonly releaseRoot: string;
  readonly nodeVersion: string;
  readonly workspaceNames: ReadonlySet<string>;
  readonly recordedLicenses: RecordedLicenses;
  readonly compiledNotices: CompiledNotices;
}): void {
  const components = new Map<string, string>();
  for (const directory of packageDirectories(join(releaseRoot, 'lib'))) {
    const manifest = Schema.decodeUnknownSync(packageManifestSchema)(
      JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8')),
    );
    if (typeof manifest.name === 'string' && workspaceNames.has(manifest.name)) continue;
    const component = `${String(manifest.name)} ${String(manifest.version)}`;
    if (components.has(component)) continue;
    const files: readonly PackageFile[] = packageFiles(directory);
    const licenses: readonly string[] = licenseTexts(files);
    if (licenses.length === 0) {
      throw new Error(
        `${component} ships no license file for ${noticesFile}. Use a version or replacement that ships its license text; do not ship it without a notice.`,
      );
    }
    const recorded = recordedLicenses[`${String(manifest.name)}@${String(manifest.version)}`];
    if (recorded === undefined) {
      throw new Error(
        `${String(manifest.name)}@${String(manifest.version)} ships without a recorded licence in ${recordPath}`,
      );
    }
    components.set(
      component,
      [
        noticeSection(component, recorded.license, licenses),
        ...compiledSections({ manifest, files, compiledNotices }),
      ].join('\n'),
    );
  }
  const nodeLicense = readFileSync(join(releaseRoot, 'node', 'LICENSE'), 'utf8').trim();
  const sections = [
    noticeSection(`Node.js ${nodeVersion}`, 'MIT', [nodeLicense]),
    ...[...components.keys()].sort().map((component) => components.get(component)),
  ];
  writeFileSync(
    join(releaseRoot, noticesFile),
    [
      `Third-party notices for ${basename(releaseRoot)}`,
      '',
      'This release includes the third-party software listed below. Each section names one component, its declared license, and its license text.',
      '',
      ...sections,
    ].join('\n'),
  );
}

export function copyShippedTexts({
  repositoryRoot,
  releaseRoot,
}: {
  readonly repositoryRoot: string;
  readonly releaseRoot: string;
}): void {
  for (const file of shippedTexts) {
    mkdirSync(dirname(join(releaseRoot, file)), { recursive: true });
    copyFileSync(join(repositoryRoot, file), join(releaseRoot, file));
  }
}

const phonePageBuildHash = 'apps/phone-page/dist/page.sha256';
const phonePageHashLine = /^([0-9a-f]{64})\n$/;

const builtPhonePageHash = (
  repositoryRoot: string,
): { readonly source: string; readonly pageSha256: string } => {
  const source = join(repositoryRoot, phonePageBuildHash);
  const text = existsSync(source) ? readFileSync(source, 'utf8') : '';
  const pageSha256 = phonePageHashLine.exec(text)?.[1];
  if (pageSha256 === undefined) {
    throw new Error(
      `${phonePageBuildHash} must hold the one-line page SHA-256 that the phone page build writes. Build @stendar/phone-page from the release commit in the release build; do not write or edit the file by hand.`,
    );
  }
  return { source, pageSha256 };
};

export function publishPhonePageHash({
  repositoryRoot,
  releaseRoot,
  outputDirectory,
  topLevel,
}: {
  readonly repositoryRoot: string;
  readonly releaseRoot: string;
  readonly outputDirectory: string;
  readonly topLevel: string;
}): PhonePageHash {
  const { source, pageSha256 } = builtPhonePageHash(repositoryRoot);
  const file = `${topLevel}-phone-page.sha256`;
  copyFileSync(source, join(releaseRoot, 'lib', 'cli', 'phone-page.sha256'));
  copyFileSync(source, join(outputDirectory, file));
  return { pageSha256, file };
}

export function copyReleaseReadme({
  repositoryRoot,
  releaseRoot,
}: {
  readonly repositoryRoot: string;
  readonly releaseRoot: string;
}): void {
  copyFileSync(join(repositoryRoot, readmeSource), join(releaseRoot, 'README.md'));
}

const curlDownload = (url: string, destination: string): void => {
  execFileSync(
    'curl',
    [
      '--retry',
      '3',
      '--retry-max-time',
      '120',
      '--connect-timeout',
      '10',
      '--max-time',
      '600',
      '-fsSLo',
      destination,
      url,
    ],
    { stdio: ['ignore', process.stderr, process.stderr] },
  );
};

const pnpm = (repositoryRoot: string, args: readonly string[]): void => {
  execFileSync('corepack', ['pnpm', ...args], {
    cwd: repositoryRoot,
    stdio: ['ignore', process.stderr, process.stderr],
  });
};

const requireBuildHost = (artifact: NodeArtifact): void => {
  if (process.platform !== 'linux' || process.arch !== 'x64') {
    throw new Error(
      `the linux-x64 release builds on linux x64, not ${process.platform} ${process.arch}`,
    );
  }
  if (process.version !== `v${artifact.version}`) {
    throw new Error(
      `build the release with Node ${artifact.version} so better-sqlite3-multiple-ciphers matches the bundled Node; this build runs ${process.version}`,
    );
  }
};

const requireEmptyOutput = (outputDirectory: string): void => {
  if (existsSync(outputDirectory) && readdirSync(outputDirectory).length > 0) {
    throw new Error(
      `${outputDirectory} must be empty before the release build writes to it. Pass --out with a new or empty directory.`,
    );
  }
  mkdirSync(outputDirectory, { recursive: true });
};

export async function buildReleaseTarball({
  repositoryRoot,
  commit,
  beta,
  channel,
  repository,
  outputDirectory,
}: {
  readonly repositoryRoot: string;
  readonly commit: string;
  readonly beta: string;
  readonly channel: ReleaseChannel;
  readonly repository: string;
  readonly outputDirectory: string;
}): Promise<ReleaseTarball> {
  confirmReleaseCommit({ repositoryRoot, commit });
  const version = releaseVersion(beta);
  const artifact: NodeArtifact = nodeArtifact('linux_x64');
  requireBuildHost(artifact);
  requireEmptyOutput(outputDirectory);
  const staging = mkdtempSync(join(tmpdir(), 'stendar-release-'));
  try {
    const topLevel = releaseTopLevel(beta);
    const releaseRoot = join(staging, topLevel);
    pnpm(repositoryRoot, [
      'turbo',
      'run',
      'build',
      '--filter=@stendar/cli...',
      '--filter=@stendar/mcp...',
      '--filter=@stendar/phone-page...',
    ]);
    for (const [name, directory] of [
      ['@stendar/cli', 'cli'],
      ['@stendar/mcp', 'mcp'],
    ] as const) {
      pnpm(repositoryRoot, [
        '--config.hoist-workspace-packages=false',
        '--filter',
        name,
        'deploy',
        '--legacy',
        '--prod',
        '--no-optional',
        join(releaseRoot, 'lib', directory),
      ]);
    }
    writeFileSync(
      join(releaseRoot, 'lib', 'cli', 'release.json'),
      `${JSON.stringify({ version, commit }, null, 2)}\n`,
    );
    const phonePage = publishPhonePageHash({
      repositoryRoot,
      releaseRoot,
      outputDirectory,
      topLevel,
    });
    pruneDeployedTree(join(releaseRoot, 'lib'));
    await acquireNode({ artifact, directory: join(releaseRoot, 'node'), download: curlDownload });
    writeLaunchers(releaseRoot);
    copyShippedTexts({ repositoryRoot, releaseRoot });
    copyReleaseReadme({ repositoryRoot, releaseRoot });
    writeThirdPartyNotices({
      releaseRoot,
      nodeVersion: artifact.version,
      workspaceNames: workspacePackageNames(repositoryRoot),
      recordedLicenses: Schema.decodeUnknownSync(recordedLicensesSchema)(
        readRecord(repositoryRoot),
      ),
      compiledNotices: Schema.decodeUnknownSync(compiledNoticesSchema)(
        readCompiledNotices(repositoryRoot),
      ),
    });
    const tarball = releaseTarballName(beta);
    const tarballPath = join(outputDirectory, tarball);
    execFileSync('tar', [
      '--sort=name',
      '--owner=0',
      '--group=0',
      '--numeric-owner',
      '--mode=go-w',
      '-czf',
      tarballPath,
      '-C',
      staging,
      topLevel,
    ]);
    const digest = await sha256Of(tarballPath);
    writeFileSync(join(outputDirectory, `${tarball}.sha256`), `${digest}  ${tarball}\n`);
    writeFileSync(
      join(outputDirectory, releaseInstallScriptName),
      releaseInstallScript({ repository, channel, beta, sha256: digest }),
      { mode: 0o644 },
    );
    return { version, tarball, tarballPath, digest, phonePage };
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({
    options: {
      commit: { type: 'string' },
      beta: { type: 'string' },
      channel: { type: 'string' },
      repository: { type: 'string' },
      out: { type: 'string' },
    },
    strict: true,
  });
  if (
    values.commit === undefined ||
    values.beta === undefined ||
    values.channel === undefined ||
    values.repository === undefined ||
    values.out === undefined
  ) {
    throw new TypeError(
      'usage: release-tarball.ts --commit <sha> --beta <n> --channel nightly|stable --repository <owner/name> --out <directory>',
    );
  }
  const channel = releaseChannels.find((candidate) => candidate === values.channel);
  if (channel === undefined) {
    throw new TypeError(`--channel must be nightly or stable, not ${values.channel}`);
  }
  const built = await buildReleaseTarball({
    repositoryRoot: fileURLToPath(new URL('../../', import.meta.url)),
    commit: values.commit,
    beta: values.beta,
    channel,
    repository: values.repository,
    outputDirectory: resolve(values.out),
  });
  process.stdout.write(`${built.digest}  ${built.tarball}\n`);
}
