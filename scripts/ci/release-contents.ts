import { existsSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { gunzipSync } from 'node:zlib';

import {
  releaseLauncherNames,
  releaseLauncherProgram,
  releaseLegalTexts,
  releaseNoticesFile,
  releaseReadmeFile,
  shippedAddonPaths,
  shippedProgramPath,
  shippedReleaseEntries,
  shippedReleasePaths,
} from '../../control/src/resources/packaged.ts';
import { releaseStampOf } from '../../interfaces/cli/src/integration/release-stamp.ts';
import { readCompiledNotices, runtimeLicense } from '../open-source/check-licenses.ts';
import {
  bundleEntry,
  bundleExternals,
  bundleStorePrefix,
  bundledStorePackage,
} from './release-bundle.ts';
import { unshippedReadmeLinks } from './release-readme-links.ts';
import { releaseStampText } from './release-tarball.ts';

type EntryKind = 'file' | 'hardlink' | 'symlink' | 'directory' | 'other';

interface TarEntry {
  readonly path: string;
  readonly kind: EntryKind;
  readonly mode: number;
  readonly linkTarget: string;
  readonly data: Buffer | undefined;
}

type FileEntry = TarEntry & { readonly data: Buffer };

export interface ReleaseComponent {
  readonly name: string;
  readonly directory: string;
  readonly license: string;
}

const isFile = (entry: TarEntry | undefined): entry is FileEntry =>
  entry?.kind === 'file' && entry.data !== undefined;

const blockSize = 512;
const entryKinds: Readonly<Record<string, EntryKind>> = {
  0: 'file',
  7: 'file',
  1: 'hardlink',
  2: 'symlink',
  5: 'directory',
};
const shippedPaths = [...shippedReleasePaths].toSorted();

const launcherLinks = shippedReleaseEntries.flatMap((entry) =>
  entry.kind === 'link' ? [entry] : [],
);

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

function tarEntries(archive: Buffer): TarEntry[] {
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
}

const topLevelOf = (tarballPath: string): RegExpExecArray | null =>
  /^(stendar-(.+))-linux-x64\.tar\.gz$/.exec(basename(tarballPath));

const elfMagic = Buffer.from([0x7f, 0x45, 0x4c, 0x46]);
const seaFuseOn = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2:1';
const bundledInput = '\n// ';
const inputLineLimit = 512;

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

const layoutFailures = (tree: ReleaseTree): string[] => {
  const shipped = new Set(shippedPaths);
  const present = tree.entries
    .map((entry) => tree.relative(entry.path))
    .filter((name) => name !== '.');
  return [
    ...present
      .filter((name) => !shipped.has(name))
      .toSorted()
      .map((name) => `unexpected ${name}`),
    ...shippedPaths.filter((name) => !present.includes(name)).map((name) => `missing ${name}`),
  ];
};

const anyCommit = '0'.repeat(40);

const carriesReleaseStamp = (program: Buffer, version: string): boolean => {
  const [head = '', tail = ''] = releaseStampText({ version, commit: anyCommit }).split(anyCommit);
  const at = program.indexOf(head);
  if (at < 0) return false;
  const tailAt = program.indexOf(tail, at + head.length);
  if (tailAt < 0) return false;
  const carried = program.subarray(at, tailAt + tail.length).toString('utf8');
  try {
    const stamp = releaseStampOf(carried);
    return stamp.kind === 'release' && stamp.version === version;
  } catch {
    return false;
  }
};

const programFailures = (tree: ReleaseTree, nodeVersion: string, version: string): string[] => {
  const entry = tree.byPath.get(`${tree.top}/${shippedProgramPath}`);
  if (!isFile(entry)) {
    return [`missing the program ${shippedProgramPath}, the single executable that carries Node`];
  }
  const failures: string[] = [];
  if ((entry.mode & 0o111) !== 0o111) {
    failures.push(`the program ${shippedProgramPath} is not executable`);
  }
  if (!entry.data.subarray(0, elfMagic.length).equals(elfMagic)) {
    failures.push(`the program ${shippedProgramPath} is not a linux-x64 executable`);
  }
  if (!entry.data.includes(seaFuseOn)) {
    failures.push(`the program ${shippedProgramPath} is not a Node single executable application`);
  }
  if (!entry.data.includes(`v${nodeVersion}`)) {
    failures.push(
      `the program ${shippedProgramPath} holds no v${nodeVersion}, the Node version that .nvmrc pins`,
    );
  }
  if (!carriesReleaseStamp(entry.data, version)) {
    failures.push(
      `the program ${shippedProgramPath} carries no release stamp asset that names ${version} and the commit it was built from, so it cannot report the version it is`,
    );
  }
  return failures;
};

const launcherFailures = (tree: ReleaseTree): string[] =>
  launcherLinks.flatMap((launcher) => {
    const entry = tree.byPath.get(`${tree.top}/${launcher.path}`);
    if (entry === undefined) return [`missing the launcher ${launcher.path}`];
    if (entry.kind !== 'symlink') {
      return [`the launcher ${launcher.path} is not a link to ${launcher.target}`];
    }
    return entry.linkTarget === launcher.target
      ? []
      : [`the launcher ${launcher.path} links to ${entry.linkTarget}, not ${launcher.target}`];
  });

const addonFailures = (tree: ReleaseTree): string[] =>
  shippedAddonPaths.flatMap((path) => {
    const entry = tree.file(`${tree.top}/${path}`);
    if (entry === undefined) return [`missing the native addon ${path}`];
    return entry.data.subarray(0, elfMagic.length).equals(elfMagic)
      ? []
      : [`the native addon ${path} is not a linux-x64 shared object`];
  });

function bundledInputLines(program: Buffer): readonly string[] {
  const lines: string[] = [];
  const marker = Buffer.from(bundledInput);
  for (let at = program.indexOf(marker); at >= 0; at = program.indexOf(marker, at + 1)) {
    const start = at + marker.length;
    const end = program.indexOf(0x0a, start);
    if (end < 0 || end - start > inputLineLimit) continue;
    lines.push(program.subarray(start, end).toString('utf8'));
  }
  return lines;
}

const bundledDependencies = (program: Buffer): readonly string[] => {
  const components = new Set<string>();
  for (const line of bundledInputLines(program)) {
    const bundled = bundledStorePackage(line);
    if (bundled !== undefined) components.add(`${bundled.name} ${bundled.version}`);
  }
  return [...components].toSorted();
};

const bundleInputFailures = (tree: ReleaseTree): string[] => {
  const program = tree.file(`${tree.top}/${shippedProgramPath}`);
  if (program === undefined) return [];
  const lines = bundledInputLines(program.data);
  return [
    ...(lines.includes(bundleEntry)
      ? []
      : [`the program ${shippedProgramPath} names no bundled input ${bundleEntry}`]),
    ...(lines.some((line) => bundledStorePackage(line) !== undefined)
      ? []
      : [`the program ${shippedProgramPath} names no package of the install it bundled`]),
  ];
};

const noticedComponents = (text: string): Set<string> =>
  new Set(
    text
      .split(/^={80}$/m)
      .slice(1)
      .flatMap((section) => {
        const notice = /^\nComponent: (.+)\nLicense: [^\n]+\n\n([\s\S]*)$/.exec(section);
        if (notice === null) return [];
        const [, component, body] = notice;
        return component !== undefined && body !== undefined && body.trim().length > 0
          ? [component]
          : [];
      }),
  );

const noticesFailures = ({
  tree,
  nodeVersion,
  repositoryRoot,
  components,
}: {
  readonly tree: ReleaseTree;
  readonly nodeVersion: string;
  readonly repositoryRoot: string;
  readonly components: readonly ReleaseComponent[];
}): string[] => {
  const notices = tree.file(`${tree.top}/${releaseNoticesFile}`);
  if (notices === undefined) return [`missing the third-party notices file ${releaseNoticesFile}`];
  const program = tree.file(`${tree.top}/${shippedProgramPath}`);
  if (program === undefined) return [];
  const text = notices.data.toString('utf8');
  const noticed = noticedComponents(text);
  const dependencies = bundledDependencies(program.data);
  const workspace = components.filter(
    ({ directory, license }) =>
      license !== runtimeLicense &&
      directory !== '.' &&
      program.data.includes(`${bundledInput}${directory}/`),
  );
  const compiled = new Set(Object.keys(readCompiledNotices(repositoryRoot)));
  return [
    ...[`Node.js ${nodeVersion}`, ...dependencies, ...workspace.map(({ name }) => name)]
      .filter((component) => !noticed.has(component))
      .map((component) => `${releaseNoticesFile} has no license text for ${component}`),
    ...dependencies
      .filter((component) => compiled.has(component.replace(' ', '@')))
      .filter((component) => !text.includes(`, compiled into ${component}\n`))
      .map(
        (component) =>
          `${releaseNoticesFile} has no notice for the code compiled into ${component}`,
      ),
  ];
};

const externalFailures = (tree: ReleaseTree): string[] => {
  const program = tree.file(`${tree.top}/${shippedProgramPath}`);
  if (program === undefined) return [];
  return Object.entries(bundleExternals)
    .filter(([name]) => program.data.includes(`${bundleStorePrefix}${name}@`))
    .map(
      ([name, reason]) =>
        `the program ${shippedProgramPath} holds the code of ${name}, which the release leaves out of the bundle: ${reason}`,
    );
};

const shippedTextFailures = (tree: ReleaseTree, repositoryRoot: string): string[] =>
  releaseLegalTexts.flatMap((file) => {
    const entry = tree.file(`${tree.top}/${file}`);
    if (entry === undefined) return [`missing the shipped text ${file}`];
    return entry.data.equals(readFileSync(join(repositoryRoot, file)))
      ? []
      : [`${file} differs from the repository's ${file}`];
  });

const readmeFailures = (tree: ReleaseTree, readmeFile: string): string[] => {
  const entry = tree.file(`${tree.top}/${releaseReadmeFile}`);
  if (entry === undefined) return [`missing the release README ${releaseReadmeFile}`];
  return entry.data.equals(readFileSync(readmeFile))
    ? []
    : [`${releaseReadmeFile} differs from the repository's ${releaseReadmeFile}`];
};

const unshippedLinkFailures = (tree: ReleaseTree): string[] => {
  const entry = tree.file(`${tree.top}/${releaseReadmeFile}`);
  if (entry === undefined) return [];
  return unshippedReadmeLinks({
    readmes: [{ file: releaseReadmeFile, source: entry.data.toString('utf8') }],
    ships: (path) => {
      if (path === '..' || path.startsWith('../')) return false;
      const real = tree.realPath(`${tree.top}/${path}`);
      return real !== undefined && within(real, tree.top) && tree.byPath.has(real);
    },
  });
};

export const releaseRemedySeparator = '. Fix: ';

const remedies = {
  tarball:
    'pass STENDAR_RELEASE_TARBALL the file that scripts/ci/release-tarball.ts wrote, without renaming it',
  entries:
    'make the release build in scripts/ci/release-tarball.ts write only regular files, directories and links inside the release directory, with no group or other write and no setuid or setgid bit',
  layout:
    'the release ships one program with every shipped module inside it, its two command links, its two native addons, and its texts. Ship exactly the files that scripts/ci/release-tarball.ts writes: the program it builds with buildReleaseProgram, the links that step makes, the native addons copyReleaseAddons copies, and the texts copyShippedTexts, copyReleaseReadme and writeThirdPartyNotices write. Every shipped module belongs in the bundle, not beside it',
  program:
    'build the program from the Node that .nvmrc pins with acquireNode and buildReleaseProgram in scripts/ci/release-tarball.ts, with the bundle that bundleReleaseProgram builds as its main and the assets releaseAssetFiles names',
  launchers:
    'link every other command to the program with buildReleaseProgram in scripts/ci/release-tarball.ts',
  addons:
    'copy each addon with copyReleaseAddons in scripts/ci/release-tarball.ts, built from source on the release platform at the locked version',
  shippedTexts:
    'copy the file unchanged from the repository root with copyShippedTexts in scripts/ci/release-tarball.ts',
  readme:
    'copy the root README.md unchanged with copyReleaseReadme in scripts/ci/release-tarball.ts',
  links:
    'a README that scripts/ci/release-tarball.ts ships is read without the repository, so link a file the release does not ship by its https://github.com/StendarCorp/Stendar/blob/main address, an image by its https://raw.githubusercontent.com/StendarCorp/Stendar/main address, and a docs page by its docs site address',
  notices:
    'generate the notices with writeThirdPartyNotices in scripts/ci/release-tarball.ts from the packages the bundle holds, and ship only dependencies that carry their license text',
  externals:
    'keep the package out of the bundle: drop the shipped dependency on it, or, for a package the release deliberately leaves out, keep it in bundleExternals in scripts/ci/release-bundle.ts and out of the code the bundle reaches',
  inputs:
    'build the program from the bundle that bundleReleaseProgram writes in scripts/ci/release-bundle.ts, which keeps the comment that names each input it holds. Without those comments this check cannot tell which packages ship in the program, so do not minify the bundle or strip its comments',
};

const fixedBy = (remedy: string, failures: readonly string[]): string[] =>
  failures.map((failure) => `${failure}${releaseRemedySeparator}${remedy}`);

export const releaseContentRemedy =
  'Each failure names a missing, extra or wrong item in the release tarball. Fix the build step in scripts/ci/release-tarball.ts that builds, copies or pins that item, rebuild the tarball, and check it again; do not add the item to an allow list or skip this check.';

export function releaseContentFailures({
  tarballPath,
  nodeVersion,
  repositoryRoot,
  readmeFile,
  components,
}: {
  readonly tarballPath: string;
  readonly nodeVersion: string;
  readonly repositoryRoot: string;
  readonly readmeFile: string;
  readonly components: readonly ReleaseComponent[];
}): string[] {
  const named = topLevelOf(tarballPath);
  const top = named?.[1];
  const version = named?.[2];
  if (top === undefined || version === undefined) {
    return fixedBy(remedies.tarball, [
      `${basename(tarballPath)} is not named stendar-<version>-linux-x64.tar.gz`,
    ]);
  }
  if (!existsSync(tarballPath))
    return fixedBy(remedies.tarball, [`missing the release tarball ${tarballPath}`]);
  const tree = new ReleaseTree(tarEntries(gunzipSync(readFileSync(tarballPath))), top);
  return [
    ...fixedBy(remedies.entries, entryFailures(tree)),
    ...fixedBy(remedies.layout, layoutFailures(tree)),
    ...fixedBy(remedies.program, programFailures(tree, nodeVersion, version)),
    ...fixedBy(remedies.launchers, launcherFailures(tree)),
    ...fixedBy(remedies.addons, addonFailures(tree)),
    ...fixedBy(remedies.shippedTexts, shippedTextFailures(tree, repositoryRoot)),
    ...fixedBy(remedies.readme, readmeFailures(tree, readmeFile)),
    ...fixedBy(remedies.links, unshippedLinkFailures(tree)),
    ...fixedBy(
      remedies.notices,
      noticesFailures({ tree, nodeVersion, repositoryRoot, components }),
    ),
    ...fixedBy(remedies.externals, externalFailures(tree)),
    ...fixedBy(remedies.inputs, bundleInputFailures(tree)),
  ];
}

export const releaseMcpCommands = releaseLauncherNames
  .filter((name) => name !== releaseLauncherProgram)
  .toSorted();
