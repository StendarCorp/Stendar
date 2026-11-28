import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, posix } from 'node:path';
import { gunzipSync } from 'node:zlib';

import { shippedTexts } from '../open-source/check-licenses.ts';
import { testCandidate } from '../security/check-test-discovery.ts';
import { unshippedReadmeLinks } from './release-readme-links.ts';
import { fieldOf } from './unknown-fields.ts';

type EntryKind = 'file' | 'hardlink' | 'symlink' | 'directory' | 'other';

export interface TarEntry {
  readonly path: string;
  readonly kind: EntryKind;
  readonly mode: number;
  readonly linkTarget: string;
  readonly data: Buffer | undefined;
}

type FileEntry = TarEntry & { readonly data: Buffer };

type Manifest = Readonly<Record<string, unknown>>;

interface PackageRoot {
  readonly directory: string;
  readonly name: unknown;
  readonly manifest: Manifest;
}

const isFile = (entry: TarEntry | undefined): entry is FileEntry =>
  entry?.kind === 'file' && entry.data !== undefined;

const isManifest = (value: unknown): value is Manifest =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const blockSize = 512;
const entryKinds: Readonly<Record<string, EntryKind>> = {
  0: 'file',
  7: 'file',
  1: 'hardlink',
  2: 'symlink',
  5: 'directory',
};
const packageRoot = /(?:^|\/)node_modules\/((?:@[^/]+\/)?[^/.@][^/]*)\/package\.json$/;
const nativeModulePackage = 'better-sqlite3-multiple-ciphers';
const nativeModuleFile = 'build/Release/better_sqlite3.node';
const peerUidModuleFile = 'dist/native/peer-uid.node';
const passwordListFile = 'dist/identity/common-passwords.password-list';
const registrationInventoryFile = '.generated/registration-inventory.json';
const launchers = ['bin/stendar', 'bin/stendar-mcp-http', 'bin/stendar-mcp-stdio'];
export const releaseMcpCommands = Object.freeze(['stendar-mcp-http', 'stendar-mcp-stdio']);
const noticesFile = 'THIRD_PARTY_NOTICES.txt';

const textField = (header: Buffer, offset: number, length: number): string => {
  const raw = header.subarray(offset, offset + length);
  const end = raw.indexOf(0);
  return raw.subarray(0, end < 0 ? length : end).toString('utf8');
};

const numericField = (header: Buffer, offset: number, length: number): number => {
  const raw = header.subarray(offset, offset + length);
  const first = raw[0] ?? 0;
  if ((first & 0x80) !== 0) {
    let value = first & 0x7f;
    for (const byte of raw.subarray(1)) value = value * 256 + byte;
    return value;
  }
  const text = textField(header, offset, length).trim();
  return text === '' ? 0 : Number.parseInt(text, 8);
};

const paxRecords = (data: Buffer): Record<string, string> => {
  const records: Record<string, string> = {};
  let offset = 0;
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset);
    const length = Number.parseInt(data.subarray(offset, space).toString('utf8'), 10);
    if (space < 0 || !Number.isInteger(length) || length <= 0) {
      throw new Error('the release tarball has a malformed pax header');
    }
    const record = data.subarray(space + 1, offset + length - 1).toString('utf8');
    const equals = record.indexOf('=');
    records[record.slice(0, equals)] = record.slice(equals + 1);
    offset += length;
  }
  return records;
};

const normalizedMember = (name: string): string =>
  name.replace(/^(?:\.\/)+/, '').replace(/\/+$/, '');

export function tarEntries(archive: Buffer): TarEntry[] {
  const entries: TarEntry[] = [];
  let pending: Record<string, string> = {};
  let offset = 0;
  while (offset + blockSize <= archive.length) {
    const header = archive.subarray(offset, offset + blockSize);
    if (header.every((byte) => byte === 0)) break;
    const typeflag = header[156] ?? 0;
    const flag = typeflag === 0 ? '0' : String.fromCharCode(typeflag);
    const metadata = flag === 'L' || flag === 'K' || flag === 'x' || flag === 'g';
    const size =
      !metadata && pending.size !== undefined
        ? Number.parseInt(pending.size, 10)
        : numericField(header, 124, 12);
    const dataStart = offset + blockSize;
    const data = archive.subarray(dataStart, dataStart + size);
    offset = dataStart + Math.ceil(size / blockSize) * blockSize;
    if (flag === 'L') pending.path = textField(data, 0, data.length);
    if (flag === 'K') pending.linkpath = textField(data, 0, data.length);
    if (flag === 'x') Object.assign(pending, paxRecords(data));
    if (metadata) continue;
    const prefix = textField(header, 257, 6) === 'ustar' ? textField(header, 345, 155) : '';
    const name = textField(header, 0, 100);
    const kind = entryKinds[flag] ?? 'other';
    entries.push({
      path: normalizedMember(pending.path ?? (prefix === '' ? name : `${prefix}/${name}`)),
      kind,
      mode: numericField(header, 100, 8),
      linkTarget: pending.linkpath ?? textField(header, 157, 100),
      data: kind === 'file' ? data : undefined,
    });
    pending = {};
  }
  return entries;
}

const within = (path: string, directory: string): boolean =>
  path === directory || path.startsWith(`${directory}/`);

const escapesTop = (path: string, top: string): boolean =>
  path.startsWith('/') || path.split('/').includes('..') || !within(path, top);

class ReleaseTree {
  readonly top: string;
  readonly entries: readonly TarEntry[];
  readonly byPath: ReadonlyMap<string, TarEntry>;

  constructor(entries: readonly TarEntry[], top: string) {
    this.top = top;
    this.entries = entries;
    this.byPath = new Map(entries.map((entry) => [entry.path, entry]));
  }

  relative(path: string): string {
    return path === this.top ? '.' : path.slice(this.top.length + 1);
  }

  realPath(path: string): string | undefined {
    const resolved: string[] = [];
    let remaining = path.split('/');
    let hops = 0;
    while (remaining.length > 0) {
      const [part, ...rest] = remaining;
      remaining = rest;
      if (part === undefined || part === '' || part === '.') continue;
      if (part === '..') {
        if (resolved.length === 0) return undefined;
        resolved.pop();
        continue;
      }
      resolved.push(part);
      const entry = this.byPath.get(resolved.join('/'));
      if (entry?.kind !== 'symlink') continue;
      hops += 1;
      if (hops > 40 || entry.linkTarget.startsWith('/')) return undefined;
      resolved.pop();
      remaining = [...entry.linkTarget.split('/'), ...remaining];
    }
    return resolved.join('/');
  }

  file(path: string): FileEntry | undefined {
    const real = this.realPath(path);
    const entry = real === undefined ? undefined : this.byPath.get(real);
    if (entry?.kind === 'hardlink') {
      const target = this.byPath.get(entry.linkTarget);
      return isFile(target) ? target : undefined;
    }
    return isFile(entry) ? entry : undefined;
  }

  json(path: string): Manifest | undefined {
    const entry = this.file(path);
    if (entry === undefined) return undefined;
    let value: unknown;
    try {
      value = JSON.parse(entry.data.toString('utf8'));
    } catch (cause) {
      throw new Error(`${path} in the release is not JSON`, { cause });
    }
    return isManifest(value) ? value : undefined;
  }

  resolvePackage(fromDirectory: string, name: string): string | undefined {
    let directory = this.realPath(fromDirectory);
    while (directory !== undefined && within(directory, this.top)) {
      const candidate =
        posix.basename(directory) === 'node_modules'
          ? undefined
          : this.realPath(`${directory}/node_modules/${name}`);
      if (candidate !== undefined && this.json(`${candidate}/package.json`)?.name === name) {
        return candidate;
      }
      directory = directory === this.top ? undefined : posix.dirname(directory);
    }
    return undefined;
  }

  packageRoots(): PackageRoot[] {
    return this.entries.flatMap((entry) => {
      const match = packageRoot.exec(entry.path);
      const manifest = match === null ? undefined : this.json(entry.path);
      return manifest === undefined
        ? []
        : [{ directory: posix.dirname(entry.path), name: manifest.name, manifest }];
    });
  }
}

const topLevelOf = (tarballPath: string): RegExpExecArray | null =>
  /^(stendar-.+)-linux-x64\.tar\.gz$/.exec(basename(tarballPath));

const nodeVersionOf = (entry: FileEntry): string => {
  const directory = mkdtempSync(join(tmpdir(), 'stendar-release-node-'));
  try {
    const binary = join(directory, 'node');
    writeFileSync(binary, entry.data);
    chmodSync(binary, 0o700);
    return execFileSync(binary, ['--version'], { encoding: 'utf8', timeout: 30000 }).trim();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
};

const entryFailures = (tree: ReleaseTree): string[] =>
  tree.entries.flatMap((entry) => {
    const failures: string[] = [];
    if (escapesTop(entry.path, tree.top)) {
      return [`${entry.path} is outside the top-level directory ${tree.top}`];
    }
    const name = tree.relative(entry.path);
    if (entry.kind !== 'symlink' && (entry.mode & 0o022) !== 0) {
      failures.push(`${name} is writable by group or other`);
    }
    if ((entry.mode & 0o6000) !== 0) failures.push(`${name} is setuid or setgid`);
    if (entry.kind === 'other') failures.push(`${name} is not a file, directory, or link`);
    if (entry.kind === 'symlink') {
      const target = tree.realPath(entry.path);
      if (target === undefined || escapesTop(target, tree.top)) {
        failures.push(`${name} links outside ${tree.top} to ${entry.linkTarget}`);
      }
    }
    if (entry.kind === 'hardlink' && escapesTop(entry.linkTarget, tree.top)) {
      failures.push(`${name} links outside ${tree.top} to ${entry.linkTarget}`);
    }
    return failures;
  });

const nodeFailures = (tree: ReleaseTree, nodeVersion: string): string[] => {
  const binary = tree.file(`${tree.top}/node/bin/node`);
  if (binary === undefined) return ['missing the bundled Node binary node/bin/node'];
  let reported: string;
  try {
    reported = nodeVersionOf(binary);
  } catch (cause) {
    return [`node/bin/node does not run: ${cause instanceof Error ? cause.message : undefined}`];
  }
  return reported === `v${nodeVersion}`
    ? []
    : [`node/bin/node reports ${reported}, not the .nvmrc version v${nodeVersion}`];
};

const launcherFailures = (tree: ReleaseTree): string[] =>
  launchers.flatMap((launcher) => {
    const entry = tree.file(`${tree.top}/${launcher}`);
    if (entry === undefined) return [`missing the launcher ${launcher}`];
    return (entry.mode & 0o111) === 0o111 ? [] : [`the launcher ${launcher} is not executable`];
  });

const commandFailures = (tree: ReleaseTree): string[] => {
  const failures: string[] = [];
  for (const entry of tree.entries) {
    const name = tree.relative(entry.path);
    if (entry.kind !== 'directory' && /^bin\/[^/]+$/.test(name) && !launchers.includes(name)) {
      failures.push(`unlisted launcher ${name}`);
    }
  }
  const manifest = tree.json(`${tree.top}/lib/mcp/package.json`);
  if (manifest === undefined) return failures;
  const bin = manifest.bin;
  const declared = typeof bin === 'object' && bin !== null ? Object.keys(bin).toSorted() : [];
  if (declared.join(',') !== releaseMcpCommands.join(',')) {
    failures.push(
      `lib/mcp/package.json declares the commands [${declared.join(', ')}], not exactly [${releaseMcpCommands.join(', ')}]`,
    );
  }
  return failures;
};

const deployedFailures = (tree: ReleaseTree): string[] => {
  const failures: string[] = [];
  for (const [directory, name] of [
    ['lib/cli', '@stendar/cli'],
    ['lib/mcp', '@stendar/mcp'],
  ]) {
    if (tree.json(`${tree.top}/${directory}/package.json`)?.name !== name) {
      failures.push(`missing the deployed package ${name} at ${directory}`);
    }
  }
  const runtime = tree.resolvePackage(`${tree.top}/lib/cli`, 'local-runtime');
  if (runtime === undefined) {
    return [...failures, 'missing the deployed package local-runtime resolved from lib/cli'];
  }
  if (tree.json(`${runtime}/${registrationInventoryFile}`) === undefined) {
    failures.push(`missing the registration inventory local-runtime/${registrationInventoryFile}`);
  }
  const control = tree.resolvePackage(runtime, '@stendar/control');
  const passwordList =
    control === undefined ? undefined : tree.file(`${control}/${passwordListFile}`);
  if (passwordList === undefined || passwordList.data.length === 0) {
    failures.push(`missing the password list @stendar/control/${passwordListFile}`);
  }
  return [...failures, ...nativeModuleFailures(tree, runtime)];
};

const nativeModuleFailures = (tree: ReleaseTree, runtime: string): string[] => {
  const failures: string[] = [];
  const binding = tree.resolvePackage(runtime, nativeModulePackage);
  const expected = binding === undefined ? undefined : `${binding}/${nativeModuleFile}`;
  if (expected === undefined || tree.file(expected) === undefined) {
    failures.push(`missing the ${nativeModulePackage} native module ${nativeModuleFile}`);
  }
  const peerUidModule = `${runtime}/${peerUidModuleFile}`;
  if (tree.file(peerUidModule) === undefined) {
    failures.push(`missing the local-runtime account check ${peerUidModuleFile}`);
  }
  if (binding !== undefined) {
    const locked = fieldOf(tree.json(`${runtime}/package.json`)?.dependencies, nativeModulePackage);
    const version = tree.json(`${binding}/package.json`)?.version;
    if (version !== locked) {
      failures.push(
        `${nativeModulePackage} ${String(version)} is not the locked version ${String(locked)}`,
      );
    }
    if (tree.entries.some((entry) => within(entry.path, `${binding}/prebuilds`))) {
      failures.push(`forbidden ${nativeModulePackage} prebuilds directory`);
    }
  }
  for (const entry of tree.entries) {
    if (
      entry.path.endsWith('.node') &&
      entry.kind !== 'directory' &&
      entry.path !== expected &&
      entry.path !== peerUidModule
    ) {
      failures.push(
        `forbidden native module ${tree.relative(entry.path)}; only ${nativeModulePackage} and the local-runtime account check ship native code`,
      );
    }
  }
  return failures;
};

const shippedTextFailures = (tree: ReleaseTree, repositoryRoot: string): string[] =>
  shippedTexts.flatMap((file) => {
    const entry = tree.file(`${tree.top}/${file}`);
    if (entry === undefined) return [`missing the shipped text ${file}`];
    return entry.data.equals(readFileSync(join(repositoryRoot, file)))
      ? []
      : [`${file} differs from the repository's ${file}`];
  });

const sdkLicenses = (repositoryRoot: string): { readonly name: unknown; readonly text: Buffer }[] =>
  readdirSync(join(repositoryRoot, 'sdk'), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(repositoryRoot, 'sdk', entry.name))
    .filter((directory) => existsSync(join(directory, 'LICENSE')))
    .map((directory) => ({
      name: fieldOf(JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8')), 'name'),
      text: readFileSync(join(directory, 'LICENSE')),
    }));

const sdkLicenseFailures = (tree: ReleaseTree, repositoryRoot: string): string[] => {
  const licenses = new Map(sdkLicenses(repositoryRoot).map(({ name, text }) => [name, text]));
  return tree.packageRoots().flatMap(({ directory, name }) => {
    const expected = licenses.get(name);
    if (expected === undefined) return [];
    const shipped = tree.file(`${directory}/LICENSE`);
    if (shipped === undefined)
      return [`${tree.relative(directory)} ships ${String(name)} without its LICENSE`];
    return shipped.data.equals(expected)
      ? []
      : [
          `${tree.relative(directory)}/LICENSE differs from the repository's licence for ${String(name)}`,
        ];
  });
};

const phonePageHash = 'lib/cli/phone-page.sha256';

const phonePageFailures = (tree: ReleaseTree): string[] => {
  const entry = tree.file(`${tree.top}/${phonePageHash}`);
  if (entry === undefined) return [`missing the phone page SHA-256 ${phonePageHash}`];
  return /^[0-9a-f]{64}\n$/.test(entry.data.toString('utf8'))
    ? []
    : [`${phonePageHash} does not hold one lowercase SHA-256 and a newline`];
};

const readmeFailures = (tree: ReleaseTree, readmeFile: string): string[] => {
  const entry = tree.file(`${tree.top}/README.md`);
  if (entry === undefined) return ['missing the release README README.md'];
  return entry.data.equals(readFileSync(readmeFile))
    ? []
    : ["README.md differs from the repository's README.md"];
};

const unshippedLinkFailures = (
  tree: ReleaseTree,
  workspacePackageNames: ReadonlySet<string>,
): string[] => {
  const commandRoots = tree.entries
    .filter(
      ({ path }) =>
        posix.basename(path) === 'package.json' &&
        posix.dirname(posix.dirname(path)) === `${tree.top}/lib`,
    )
    .map(({ path }) => ({ directory: posix.dirname(path), name: tree.json(path)?.name }));
  const readmes = [
    'README.md',
    ...[...commandRoots, ...tree.packageRoots()]
      .filter(({ name }) => typeof name === 'string' && workspacePackageNames.has(name))
      .map(({ directory }) => `${tree.relative(directory)}/README.md`),
  ];
  return unshippedReadmeLinks({
    readmes: [...new Set(readmes)].flatMap((file) => {
      const entry = tree.file(`${tree.top}/${file}`);
      return entry === undefined ? [] : [{ file, source: entry.data.toString('utf8') }];
    }),
    ships: (path) => {
      if (path === '..' || path.startsWith('../')) return false;
      const real = tree.realPath(`${tree.top}/${path}`);
      return real !== undefined && within(real, tree.top) && tree.byPath.has(real);
    },
  });
};

const noticedComponents = (text: string): Set<string> =>
  new Set(
    text
      .split(/^={80}$/m)
      .slice(1)
      .flatMap((section) => {
        const notice = /^\nComponent: (\S+ \S+)\nLicense: [^\n]+\n\n([\s\S]*)$/.exec(section);
        if (notice === null) return [];
        const [, component, body] = notice;
        return component !== undefined && body !== undefined && body.trim().length > 0
          ? [component]
          : [];
      }),
  );

const noticesFailures = (
  tree: ReleaseTree,
  nodeVersion: string,
  workspacePackageNames: ReadonlySet<string>,
): string[] => {
  const entry = tree.file(`${tree.top}/${noticesFile}`);
  if (entry === undefined) return [`missing the third-party notices file ${noticesFile}`];
  const noticed = noticedComponents(entry.data.toString('utf8'));
  const thirdPartyRoots = tree
    .packageRoots()
    .filter(({ name }) => typeof name !== 'string' || !workspacePackageNames.has(name));
  const components = [
    `Node.js ${nodeVersion}`,
    ...thirdPartyRoots.map(({ name, manifest }) => `${String(name)} ${String(manifest.version)}`),
  ];
  const text = entry.data.toString('utf8');
  const compiled = thirdPartyRoots
    .filter(({ directory }) =>
      tree.entries.some(
        ({ path }) =>
          path.startsWith(`${directory}/`) &&
          path.endsWith('.node') &&
          !path
            .slice(directory.length + 1)
            .split('/')
            .includes('node_modules'),
      ),
    )
    .map(({ name, manifest }) => `${String(name)} ${String(manifest.version)}`)
    .filter((component) => !text.includes(`, compiled into ${component}\n`))
    .map((component) => `${noticesFile} has no notice for the code compiled into ${component}`);
  return [
    ...[...new Set(components)]
      .filter((component) => !noticed.has(component))
      .map((component) => `${noticesFile} has no license text for ${component}`),
    ...new Set(compiled),
  ];
};

export const isStendarPackageOutsideWorkspace = (
  name: unknown,
  workspacePackageNames: ReadonlySet<string>,
): boolean =>
  /^(?:@stendar\/|stendar(?:-|$))/.test(String(name)) &&
  !(typeof name === 'string' && workspacePackageNames.has(name));

const forbiddenFailures = (
  tree: ReleaseTree,
  workspacePackageNames: ReadonlySet<string>,
): string[] => {
  const failures: string[] = [];
  for (const { directory, name } of tree.packageRoots()) {
    if (isStendarPackageOutsideWorkspace(name, workspacePackageNames)) {
      failures.push(
        `forbidden ${String(name)} at ${tree.relative(directory)}: no workspace package has that name`,
      );
    }
  }
  for (const entry of tree.entries) {
    const name = tree.relative(entry.path);
    const segments = entry.path.split('/');
    if (
      entry.path.includes('verification-venue') ||
      segments.includes('stendar-verification-daemon')
    ) {
      failures.push(`forbidden verification venue ${name}`);
    }
    if (segments.some((segment) => segment === 'keytar' || segment.startsWith('keytar@'))) {
      failures.push(`forbidden keytar ${name}`);
    }
    if (entry.kind !== 'directory' && testCandidate.test(entry.path)) {
      failures.push(`forbidden test file ${name}`);
    }
  }
  return failures;
};

export const releaseRemedySeparator = '. Fix: ';

const remedies = {
  tarball:
    'pass STENDAR_RELEASE_TARBALL the file that scripts/ci/release-tarball.ts wrote, without renaming it',
  entries:
    'make the release build in scripts/ci/release-tarball.ts write only regular files, directories and links inside the release directory, with no group or other write and no setuid or setgid bit',
  node: 'bundle the Node that .nvmrc pins through acquireNode in scripts/ci/release-tarball.ts',
  launchers:
    'write every launcher under bin/ as an executable file with writeLaunchers in scripts/ci/release-tarball.ts',
  commands:
    'ship only the listed commands: drop the extra command from writeLaunchers in scripts/ci/release-tarball.ts or from the package bin field. A new command is a product decision; add it to launchers or releaseMcpCommands in scripts/ci/release-contents.ts only with that decision',
  deployed:
    'deploy the package and its data files in the pnpm deploy step of scripts/ci/release-tarball.ts; build the native module from source at the locked version and let pruneDeployedTree remove its prebuilds',
  shippedTexts:
    'copy the file unchanged from the repository root with copyShippedTexts in scripts/ci/release-tarball.ts',
  sdkLicenses:
    "keep the SDK package's LICENSE in its package directory under sdk/ and let the pnpm deploy step of scripts/ci/release-tarball.ts copy it unchanged",
  phonePage:
    'build @stendar/phone-page in the release build and copy the page.sha256 it writes with publishPhonePageHash in scripts/ci/release-tarball.ts',
  readme:
    'copy the root README.md unchanged with copyReleaseReadme in scripts/ci/release-tarball.ts',
  links:
    'a README that scripts/ci/release-tarball.ts ships is read without the repository, so link a file the release does not ship by its https://github.com/StendarCorp/Stendar/blob/main address, an image by its https://raw.githubusercontent.com/StendarCorp/Stendar/main address, and a docs page by its docs site address',
  notices:
    'generate the notices with writeThirdPartyNotices in scripts/ci/release-tarball.ts, and ship only dependencies that carry their license text',
  forbidden:
    'keep the item out of the release: drop the shipped dependency on it, or remove it in pruneDeployedTree in scripts/ci/release-tarball.ts; do not add it to an allow list',
};

const fixedBy = (remedy: string, failures: readonly string[]): string[] =>
  failures.map((failure) => `${failure}${releaseRemedySeparator}${remedy}`);

export const releaseContentRemedy =
  'Each failure names a missing, extra or wrong item in the release tarball. Fix the build step in scripts/ci/release-tarball.ts that copies, prunes or pins that item, rebuild the tarball, and check it again; do not add the item to an allow list or skip this check.';

export function releaseContentFailures({
  tarballPath,
  nodeVersion,
  repositoryRoot,
  readmeFile,
  workspacePackageNames,
}: {
  readonly tarballPath: string;
  readonly nodeVersion: string;
  readonly repositoryRoot: string;
  readonly readmeFile: string;
  readonly workspacePackageNames: ReadonlySet<string>;
}): string[] {
  const top = topLevelOf(tarballPath)?.[1];
  if (top === undefined) {
    return fixedBy(remedies.tarball, [
      `${basename(tarballPath)} is not named stendar-<version>-linux-x64.tar.gz`,
    ]);
  }
  if (!existsSync(tarballPath))
    return fixedBy(remedies.tarball, [`missing the release tarball ${tarballPath}`]);
  const tree = new ReleaseTree(tarEntries(gunzipSync(readFileSync(tarballPath))), top);
  return [
    ...fixedBy(remedies.entries, entryFailures(tree)),
    ...fixedBy(remedies.node, nodeFailures(tree, nodeVersion)),
    ...fixedBy(remedies.launchers, launcherFailures(tree)),
    ...fixedBy(remedies.commands, commandFailures(tree)),
    ...fixedBy(remedies.deployed, deployedFailures(tree)),
    ...fixedBy(remedies.phonePage, phonePageFailures(tree)),
    ...fixedBy(remedies.shippedTexts, shippedTextFailures(tree, repositoryRoot)),
    ...fixedBy(remedies.sdkLicenses, sdkLicenseFailures(tree, repositoryRoot)),
    ...fixedBy(remedies.readme, readmeFailures(tree, readmeFile)),
    ...fixedBy(remedies.links, unshippedLinkFailures(tree, workspacePackageNames)),
    ...fixedBy(remedies.notices, noticesFailures(tree, nodeVersion, workspacePackageNames)),
    ...fixedBy(remedies.forbidden, forbiddenFailures(tree, workspacePackageNames)),
  ];
}
