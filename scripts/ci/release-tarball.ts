import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  createReadStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import { Schema } from 'effect';

import {
  packagedAddonKeys,
  packagedAddons,
  packagedTexts,
  releaseAddonDirectory,
  releaseBinDirectory,
  releaseLauncherNames,
  releaseLauncherProgram,
  releaseLegalTexts,
  releaseNoticesFile,
  releaseReadmeFile,
  type PackagedAddonKey,
  type PackagedTextKey,
} from '../../control/src/resources/packaged.ts';
import {
  compiledNoticesPath,
  licenseTexts,
  packageFiles,
  readCompiledNotices,
  readRecord,
  recordPath,
  runtimeLicense,
} from '../open-source/check-licenses.ts';
import type { PackageFile } from '../open-source/check-licenses.ts';
import { enumerateWorkspacePackages } from '../open-source/check-readiness-classifications.ts';
import { releaseInstallScript, releaseInstallScriptName } from './release-install-script.ts';
import {
  bundleEntry,
  bundleReleaseProgram,
  bundledWorkspaceDirectories,
  type BundledPackage,
} from './release-bundle.ts';
import {
  releaseChannels,
  releaseTarballName,
  releaseTopLevel,
  releaseVersion,
  type ReleaseChannel,
} from './release-plan.ts';
import { nodeArtifact, type NodeArtifact } from '../security/node-artifact.ts';
export type { NodeArtifact } from '../security/node-artifact.ts';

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

export interface WorkspaceComponent {
  readonly name: string;
  readonly directory: string;
  readonly license: string;
}

const workspaceManifestSchema = Schema.Struct({ name: Schema.String, license: Schema.String });

const exitStatus = (cause: unknown): unknown =>
  typeof cause === 'object' && cause !== null && 'status' in cause ? cause.status : undefined;

const noticeSeparator = '='.repeat(80);
const bundleFile = 'stendar.mjs';
const releaseStampFile = 'release.json';

export const releaseStampText = (stamp: {
  readonly version: string;
  readonly commit: string;
}): string => `${JSON.stringify({ version: stamp.version, commit: stamp.commit }, null, 2)}\n`;
const phonePageDigestFile = 'phone-page.sha256';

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

interface Checkout {
  readonly repositoryRoot: string;
  readonly commit: string;
}

function confirmCheckout({ repositoryRoot, commit }: Checkout): void {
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
  if (gitOutput(repositoryRoot, ['status', '--porcelain']).length > 0) {
    throw new Error(
      'the release checkout has uncommitted changes. Commit and merge them, or build from a clean checkout of the release commit.',
    );
  }
}

export function confirmReleaseCommit(checkout: Checkout): void {
  confirmCheckout(checkout);
  const { repositoryRoot, commit } = checkout;
  if (!containsCommit(repositoryRoot, commit, 'refs/remotes/origin/main')) {
    throw new Error(
      `release commit ${commit} is not on origin/main. Merge the change to main first and release a commit from main; fetch origin/main if it is stale.`,
    );
  }
}

export function confirmInstallationCandidate(
  checkout: Checkout,
  eventCommit: string | undefined,
): void {
  if (eventCommit !== checkout.commit)
    throw new Error('Installation test requires the exact event commit');
  confirmCheckout(checkout);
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

const seaConfigFile = 'sea-config.json';

export function releaseAssetFiles({
  repositoryRoot,
  releaseStamp,
  phonePageDigest,
}: {
  readonly repositoryRoot: string;
  readonly releaseStamp: string;
  readonly phonePageDigest: string;
}): Readonly<Record<PackagedTextKey, string>> {
  return {
    'registration-inventory': join(repositoryRoot, packagedTexts['registration-inventory'].path),
    'release-stamp': releaseStamp,
    'phone-page-digest': phonePageDigest,
  };
}

const prebuiltAddons = (packageRoot: string): readonly string[] => {
  const prebuilds = join(packageRoot, 'prebuilds');
  if (!existsSync(prebuilds)) return [];
  return readdirSync(prebuilds, { recursive: true, encoding: 'utf8' }).filter((entry) =>
    entry.endsWith('.node'),
  );
};

const runtimePackageDirectory = 'apps/local-runtime';
export const databasePackage = 'better-sqlite3-multiple-ciphers';

const databasePackageRoot = (repositoryRoot: string): string => {
  const load = createRequire(join(repositoryRoot, runtimePackageDirectory, 'package.json'));
  return dirname(load.resolve(`${databasePackage}/package.json`));
};

const databaseAddonFile = (repositoryRoot: string): string => {
  const packageRoot = databasePackageRoot(repositoryRoot);
  const prebuilt = prebuiltAddons(packageRoot);
  if (prebuilt.length > 0) {
    throw new Error(
      `${join(packageRoot, 'prebuilds')} still holds ${prebuilt.join(', ')}, so the install did not build better-sqlite3-multiple-ciphers from source. Install on the release platform with the patch that removes its prebuilds; do not ship a prebuilt binary.`,
    );
  }
  const built = join(packageRoot, 'build', 'Release', 'better_sqlite3.node');
  if (!existsSync(built)) {
    throw new Error(
      `${built} is missing. Run pnpm install on the release platform and make the better-sqlite3-multiple-ciphers build succeed (pnpm-workspace.yaml allows it).`,
    );
  }
  return built;
};

export function releaseAddonFiles(
  repositoryRoot: string,
): Readonly<Record<PackagedAddonKey, string>> {
  return {
    'better-sqlite3': databaseAddonFile(repositoryRoot),
    'peer-uid': join(repositoryRoot, packagedAddons['peer-uid'].source.path),
  };
}

export function releaseAddonPackages(
  repositoryRoot: string,
): Readonly<Record<PackagedAddonKey, string>> {
  return {
    'better-sqlite3': databasePackageRoot(repositoryRoot),
    'peer-uid': join(repositoryRoot, runtimePackageDirectory),
  };
}

const addonPackageManifestSchema = Schema.Struct({
  name: Schema.String,
  version: Schema.String,
  dependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
});

const addonPackageManifest = (packageDirectory: string) =>
  Schema.decodeUnknownSync(addonPackageManifestSchema, { onExcessProperty: 'preserve' })(
    JSON.parse(readFileSync(join(packageDirectory, 'package.json'), 'utf8')),
  );

const installedVersion = (packageDirectory: string, dependency: string): string | undefined => {
  for (const candidate of [
    join(packageDirectory, 'node_modules', dependency),
    join(dirname(packageDirectory), dependency),
  ]) {
    if (!existsSync(join(candidate, 'package.json'))) continue;
    return addonPackageManifest(candidate).version;
  }
  return undefined;
};

export function uncoveredAddonDependencies(input: {
  readonly addonPackages: readonly string[];
  readonly bundledComponents: ReadonlySet<string>;
  readonly compiledNotices: CompiledNotices;
}): readonly string[] {
  return input.addonPackages.flatMap((packageDirectory) => {
    const manifest = addonPackageManifest(packageDirectory);
    const recorded = input.compiledNotices[`${manifest.name}@${manifest.version}`];
    const noticed = new Set((recorded?.components ?? []).map(({ component }) => component));
    return Object.entries(manifest.dependencies ?? {}).flatMap(([name, range]) => {
      if (range.startsWith('workspace:')) return [];
      const version = installedVersion(packageDirectory, name);
      if (version === undefined) {
        return [`${name}, declared by ${manifest.name}, is not installed`];
      }
      const component = `${name} ${version}`;
      return input.bundledComponents.has(component) || noticed.has(component)
        ? []
        : [`${component}, a dependency of ${manifest.name} ${manifest.version}`];
    });
  });
}

export function copyReleaseAddons({
  repositoryRoot,
  releaseRoot,
}: {
  readonly repositoryRoot: string;
  readonly releaseRoot: string;
}): void {
  const directory = join(releaseRoot, releaseAddonDirectory);
  mkdirSync(directory, { recursive: true });
  const files = releaseAddonFiles(repositoryRoot);
  for (const key of packagedAddonKeys) {
    const addon = packagedAddons[key];
    const source = files[key];
    if (!existsSync(source)) {
      throw new Error(
        `${source} is missing, so the release cannot ship ${addon.file}. Build the workspace on the release platform before this step.`,
      );
    }
    copyFileSync(source, join(directory, addon.file));
  }
}

export function writeSingleExecutable({
  mainFile,
  output,
  nodeExecutable,
  assets,
  workingDirectory,
}: {
  readonly mainFile: string;
  readonly output: string;
  readonly nodeExecutable: string;
  readonly assets: Readonly<Record<string, string>>;
  readonly workingDirectory: string;
}): void {
  const configPath = join(workingDirectory, seaConfigFile);
  writeFileSync(
    configPath,
    `${JSON.stringify(
      {
        main: mainFile,
        output,
        disableExperimentalSEAWarning: true,
        mainFormat: 'module',
        executable: nodeExecutable,
        assets,
      },
      null,
      2,
    )}\n`,
  );
  execFileSync(process.execPath, ['--build-sea', configPath], {
    stdio: ['ignore', process.stderr, process.stderr],
  });
}

export function buildReleaseProgram({
  releaseRoot,
  mainFile,
  assets,
  nodeExecutable,
  workingDirectory,
}: {
  readonly releaseRoot: string;
  readonly mainFile: string;
  readonly assets: Readonly<Record<PackagedTextKey, string>>;
  readonly nodeExecutable: string;
  readonly workingDirectory: string;
}): void {
  for (const [key, file] of Object.entries(assets)) {
    if (!existsSync(file)) {
      throw new Error(
        `${file} is missing, so the release program would hold no ${key} asset and the shipped code that reads it would fail. Build the workspace and write the release files before this step.`,
      );
    }
  }
  const binDirectory = join(releaseRoot, releaseBinDirectory);
  mkdirSync(binDirectory, { recursive: true });
  const program = join(binDirectory, releaseLauncherProgram);
  writeSingleExecutable({
    mainFile,
    output: program,
    nodeExecutable,
    assets,
    workingDirectory,
  });
  chmodSync(program, 0o755);
  for (const name of releaseLauncherNames) {
    if (name === releaseLauncherProgram) continue;
    symlinkSync(releaseLauncherProgram, join(binDirectory, name));
  }
}

export function workspaceComponents(repositoryRoot: string): readonly WorkspaceComponent[] {
  const workspaceYaml = readFileSync(join(repositoryRoot, 'pnpm-workspace.yaml'), 'utf8');
  return ['.', ...enumerateWorkspacePackages(repositoryRoot, workspaceYaml)].map((directory) => {
    const manifest = Schema.decodeUnknownSync(workspaceManifestSchema, {
      onExcessProperty: 'preserve',
    })(JSON.parse(readFileSync(join(repositoryRoot, directory, 'package.json'), 'utf8')));
    return { name: manifest.name, directory, license: manifest.license };
  });
}

const noticeSection = (component: string, license: string, texts: readonly string[]): string =>
  [noticeSeparator, `Component: ${component}`, `License: ${license}`, '', ...texts, ''].join('\n');

const compiledSections = ({
  bundled,
  files,
  compiledNotices,
}: {
  readonly bundled: BundledPackage;
  readonly files: readonly PackageFile[];
  readonly compiledNotices: CompiledNotices;
}): string[] => {
  const binaries = files.filter(({ name }) => name.endsWith('.node'));
  if (binaries.length === 0) return [];
  const key = `${bundled.name}@${bundled.version}`;
  const recorded = compiledNotices[key];
  const binaryPaths = binaries.map(({ relativePath }) => relativePath);
  if (recorded === undefined || !binaryPaths.includes(recorded.binary)) {
    throw new Error(
      `${key} ships compiled code in ${binaryPaths.join(', ')} without a recorded notice for it in ${compiledNoticesPath}. Read the licence headers of the source that builds it and record each component with its licence text; do not ship it without a notice.`,
    );
  }
  return recorded.components.map((component) =>
    noticeSection(
      `${component.component}, compiled into ${bundled.name} ${bundled.version}`,
      component.license,
      [component.text.join('\n')],
    ),
  );
};

const workspaceSection = ({
  repositoryRoot,
  component,
}: {
  readonly repositoryRoot: string;
  readonly component: WorkspaceComponent;
}): string => {
  const licenseFile = join(repositoryRoot, component.directory, 'LICENSE');
  if (!existsSync(licenseFile)) {
    throw new Error(
      `${component.directory} is in the release program under ${component.license}, which is not ${runtimeLicense}, and it ships no LICENSE of its own for ${releaseNoticesFile}. Add its licence text at ${component.directory}/LICENSE.`,
    );
  }
  return noticeSection(component.name, component.license, [
    readFileSync(licenseFile, 'utf8').trim(),
  ]);
};

export function writeThirdPartyNotices({
  repositoryRoot,
  releaseRoot,
  nodeVersion,
  nodeLicenseFile,
  bundled,
  bundledWorkspace,
  addonPackages,
  recordedLicenses,
  compiledNotices,
}: {
  readonly repositoryRoot: string;
  readonly releaseRoot: string;
  readonly nodeVersion: string;
  readonly nodeLicenseFile: string;
  readonly bundled: readonly BundledPackage[];
  readonly bundledWorkspace: readonly WorkspaceComponent[];
  readonly addonPackages: readonly string[];
  readonly recordedLicenses: RecordedLicenses;
  readonly compiledNotices: CompiledNotices;
}): void {
  const components = new Map<string, string>();
  for (const dependency of bundled) {
    const component = `${dependency.name} ${dependency.version}`;
    if (components.has(component)) continue;
    const directory = join(repositoryRoot, dependency.directory);
    const files: readonly PackageFile[] = packageFiles(directory);
    const licenses: readonly string[] = licenseTexts(files);
    if (licenses.length === 0) {
      throw new Error(
        `${component} ships no license file for ${releaseNoticesFile}. Use a version or replacement that ships its license text; do not ship it without a notice.`,
      );
    }
    const recorded = recordedLicenses[`${dependency.name}@${dependency.version}`];
    if (recorded === undefined) {
      throw new Error(
        `${dependency.name}@${dependency.version} ships without a recorded licence in ${recordPath}`,
      );
    }
    components.set(
      component,
      [
        noticeSection(component, recorded.license, licenses),
        ...compiledSections({ bundled: dependency, files, compiledNotices }),
      ].join('\n'),
    );
  }
  for (const component of bundledWorkspace) {
    if (component.license === runtimeLicense) continue;
    components.set(component.name, workspaceSection({ repositoryRoot, component }));
  }
  const uncovered = uncoveredAddonDependencies({
    addonPackages,
    bundledComponents: new Set(components.keys()),
    compiledNotices,
  });
  if (uncovered.length > 0) {
    throw new Error(
      `the release ships a native addon built from a package whose dependency has no notice in ${releaseNoticesFile}: ${uncovered.join(
        '; ',
      )}. Each one compiles into the shipped addon, so record it as a component of that addon's package in ${compiledNoticesPath} with its licence text, or drop the dependency.`,
    );
  }
  const nodeLicense = readFileSync(nodeLicenseFile, 'utf8').trim();
  const sections = [
    noticeSection(`Node.js ${nodeVersion}`, 'MIT', [nodeLicense]),
    ...[...components.keys()].sort().map((component) => components.get(component)),
  ];
  writeFileSync(
    join(releaseRoot, releaseNoticesFile),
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
  for (const file of releaseLegalTexts) {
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
  stagingDirectory,
  outputDirectory,
  topLevel,
}: {
  readonly repositoryRoot: string;
  readonly stagingDirectory: string;
  readonly outputDirectory: string;
  readonly topLevel: string;
}): PhonePageHash & { readonly digestFile: string } {
  const { source, pageSha256 } = builtPhonePageHash(repositoryRoot);
  const file = `${topLevel}-phone-page.sha256`;
  const digestFile = join(stagingDirectory, phonePageDigestFile);
  copyFileSync(source, digestFile);
  copyFileSync(source, join(outputDirectory, file));
  return { pageSha256, file, digestFile };
}

export function copyReleaseReadme({
  repositoryRoot,
  releaseRoot,
}: {
  readonly repositoryRoot: string;
  readonly releaseRoot: string;
}): void {
  copyFileSync(join(repositoryRoot, releaseReadmeFile), join(releaseRoot, releaseReadmeFile));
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

interface TarballInput extends Checkout {
  readonly beta: string;
  readonly outputDirectory: string;
}

export async function buildReleaseTarball(
  input: TarballInput & { readonly channel: ReleaseChannel; readonly repository: string },
): Promise<ReleaseTarball> {
  confirmReleaseCommit(input);
  const built = await packageCheckout(input);
  const { outputDirectory, repository, channel, beta } = input;
  const { tarball, digest } = built;
  writeFileSync(join(outputDirectory, `${tarball}.sha256`), `${digest}  ${tarball}\n`);
  writeFileSync(
    join(outputDirectory, releaseInstallScriptName),
    releaseInstallScript({ repository, channel, beta, sha256: digest }),
    { mode: 0o644 },
  );
  return built;
}

async function packageCheckout({
  repositoryRoot,
  commit,
  beta,
  outputDirectory,
}: TarballInput): Promise<ReleaseTarball> {
  const version = releaseVersion(beta);
  const artifact: NodeArtifact = nodeArtifact('linux_x64');
  requireBuildHost(artifact);
  requireEmptyOutput(outputDirectory);
  const staging = mkdtempSync(join(tmpdir(), 'stendar-release-'));
  try {
    const topLevel = releaseTopLevel(beta);
    const releaseRoot = join(staging, topLevel);
    mkdirSync(releaseRoot, { recursive: true });
    pnpm(repositoryRoot, [
      'turbo',
      'run',
      'build',
      '--filter=@stendar/cli...',
      '--filter=@stendar/mcp...',
      '--filter=@stendar/phone-page...',
    ]);
    const releaseStamp = join(staging, releaseStampFile);
    writeFileSync(releaseStamp, releaseStampText({ version, commit }));
    const phonePage = publishPhonePageHash({
      repositoryRoot,
      stagingDirectory: staging,
      outputDirectory,
      topLevel,
    });
    const bundle = await bundleReleaseProgram({
      repositoryRoot,
      entry: bundleEntry,
      outputFile: join(staging, bundleFile),
    });
    const nodeDirectory = join(staging, 'node');
    await acquireNode({ artifact, directory: nodeDirectory, download: curlDownload });
    buildReleaseProgram({
      releaseRoot,
      mainFile: bundle.outputFile,
      assets: releaseAssetFiles({
        repositoryRoot,
        releaseStamp,
        phonePageDigest: phonePage.digestFile,
      }),
      nodeExecutable: join(nodeDirectory, 'bin', 'node'),
      workingDirectory: staging,
    });
    copyReleaseAddons({ repositoryRoot, releaseRoot });
    copyShippedTexts({ repositoryRoot, releaseRoot });
    copyReleaseReadme({ repositoryRoot, releaseRoot });
    const components = new Map(
      workspaceComponents(repositoryRoot).map((component) => [component.directory, component]),
    );
    writeThirdPartyNotices({
      repositoryRoot,
      releaseRoot,
      nodeVersion: artifact.version,
      nodeLicenseFile: join(nodeDirectory, 'LICENSE'),
      bundled: bundle.packages,
      bundledWorkspace: bundledWorkspaceDirectories({
        metafile: bundle.metafile,
        directories: [...components.keys()],
      }).flatMap((directory) => {
        const component = components.get(directory);
        return component === undefined ? [] : [component];
      }),
      addonPackages: Object.values(releaseAddonPackages(repositoryRoot)),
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
    return { version, tarball, tarballPath, digest, phonePage };
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({
    options: {
      'test-install': { type: 'boolean' },
      commit: { type: 'string' },
      beta: { type: 'string' },
      channel: { type: 'string' },
      repository: { type: 'string' },
      out: { type: 'string' },
    },
    strict: true,
  });
  if (values.commit === undefined || values.beta === undefined || values.out === undefined)
    throw new TypeError(
      'usage: release-tarball.ts --commit <sha> --beta <n> --out <directory> (--test-install | --channel nightly|stable --repository <owner/name>)',
    );
  const input = {
    repositoryRoot: fileURLToPath(new URL('../../', import.meta.url)),
    commit: values.commit,
    beta: values.beta,
    outputDirectory: resolve(values.out),
  };
  if (values['test-install']) {
    if (values.channel !== undefined || values.repository !== undefined)
      throw new TypeError('An installation test cannot specify a release destination');
    confirmInstallationCandidate(input, process.env.GITHUB_SHA);
    await packageCheckout(input);
  } else {
    const channel = releaseChannels.find((candidate) => candidate === values.channel);
    if (channel === undefined || values.repository === undefined)
      throw new TypeError(
        'A release requires --channel nightly|stable and --repository <owner/name>',
      );
    const built = await buildReleaseTarball({ ...input, channel, repository: values.repository });
    process.stdout.write(`${built.digest}  ${built.tarball}\n`);
  }
}
