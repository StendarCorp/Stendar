import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  type Stats,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { getAsset, isSea } from 'node:sea';
import { fileURLToPath } from 'node:url';

export type PackagedResourceSource =
  | { readonly kind: 'module'; readonly path: string }
  | { readonly kind: 'release-only' };

export const releaseBinDirectory = 'bin';

export const releaseAddonDirectory = 'lib';

export const releaseLauncherProgram = 'stendar';

export const releaseLauncherNames = [
  releaseLauncherProgram,
  'stendar-mcp-http',
  'stendar-mcp-stdio',
] as const;

export type ReleaseLauncherName = (typeof releaseLauncherNames)[number];

export const releaseLicenseFile = 'LICENSE';

export const releaseAdditionalPermissionFile = 'LICENSE-ADDITIONAL-PERMISSION';

export const releaseLegalTexts = [releaseLicenseFile, releaseAdditionalPermissionFile] as const;

export const releaseNoticesFile = 'THIRD_PARTY_NOTICES.txt';

export const releaseReadmeFile = 'README.md';

export const packagedTextKeys = [
  'registration-inventory',
  'release-stamp',
  'phone-page-digest',
] as const;

export type PackagedTextKey = (typeof packagedTextKeys)[number];

export const packagedTexts = {
  'registration-inventory': {
    kind: 'module',
    path: 'apps/local-runtime/.generated/registration-inventory.json',
  },
  'release-stamp': { kind: 'release-only' },
  'phone-page-digest': { kind: 'release-only' },
} as const satisfies Readonly<Record<PackagedTextKey, PackagedResourceSource>>;

export const packagedAddonKeys = ['better-sqlite3', 'peer-uid'] as const;

export type PackagedAddonKey = (typeof packagedAddonKeys)[number];

export const packagedAddons = {
  'better-sqlite3': { file: 'better_sqlite3.node', source: { kind: 'release-only' } },
  'peer-uid': {
    file: 'peer-uid.node',
    source: { kind: 'module', path: 'apps/local-runtime/dist/native/peer-uid.node' },
  },
} as const satisfies Readonly<
  Record<PackagedAddonKey, { readonly file: string; readonly source: PackagedResourceSource }>
>;

export type ModuleAddonKey = {
  [Key in PackagedAddonKey]: (typeof packagedAddons)[Key]['source']['kind'] extends 'module'
    ? Key
    : never;
}[PackagedAddonKey];

export const shippedProgramPath = `${releaseBinDirectory}/${releaseLauncherProgram}`;

export const shippedAddonPaths: readonly string[] = packagedAddonKeys.map(
  (key) => `${releaseAddonDirectory}/${packagedAddons[key].file}`,
);

export type ShippedEntry =
  | { readonly kind: 'directory'; readonly path: string; readonly mode: number }
  | { readonly kind: 'file'; readonly path: string; readonly mode: number }
  | { readonly kind: 'link'; readonly path: string; readonly target: string };

const programMode = 0o755;

const shippedFileMode = 0o644;

export const shippedDirectoryMode = 0o755;

const shippedContentEntries: readonly ShippedEntry[] = [
  { kind: 'file', path: shippedProgramPath, mode: programMode },
  ...releaseLauncherNames
    .filter((name) => name !== releaseLauncherProgram)
    .map(
      (name) =>
        ({
          kind: 'link',
          path: `${releaseBinDirectory}/${name}`,
          target: releaseLauncherProgram,
        }) as const,
    ),
  ...[...shippedAddonPaths, ...releaseLegalTexts, releaseNoticesFile, releaseReadmeFile].map(
    (path) => ({ kind: 'file', path, mode: shippedFileMode }) as const,
  ),
];

const holdingDirectories = (path: string): readonly string[] => {
  const names = path.split('/').slice(0, -1);
  return names.map((_, depth) => names.slice(0, depth + 1).join('/'));
};

export const shippedReleaseEntries: readonly ShippedEntry[] = [
  ...[...new Set(shippedContentEntries.flatMap((entry) => holdingDirectories(entry.path)))].map(
    (path) => ({ kind: 'directory', path, mode: shippedDirectoryMode }) as const,
  ),
  ...shippedContentEntries,
];

export const shippedReleasePaths: readonly string[] = shippedReleaseEntries.map(
  (entry) => entry.path,
);

const errnoCode = (cause: unknown): string | undefined =>
  cause instanceof Error && 'code' in cause && typeof cause.code === 'string'
    ? cause.code
    : undefined;

const absentEntryCodes = new Set(['ENOENT', 'ENOTDIR']);

const isAbsentEntry = (cause: unknown): boolean => absentEntryCodes.has(errnoCode(cause) ?? '');

const unreadableEntry = (path: string, cause: unknown): string =>
  isAbsentEntry(cause)
    ? `${path} is missing`
    : `${path} cannot be read (${errnoCode(cause) ?? String(cause)})`;

export const shippedEntryFault = (root: string, entry: ShippedEntry): string | undefined => {
  const path = join(root, entry.path);
  try {
    const found = lstatSync(path);
    if (entry.kind === 'directory') {
      return found.isDirectory() ? undefined : `${path} is not a directory`;
    }
    if (entry.kind === 'file') {
      return found.isFile() ? undefined : `${path} is not a regular file`;
    }
    if (!found.isSymbolicLink()) return `${path} is not a link to ${entry.target}`;
    const target = readlinkSync(path);
    return target === entry.target ? undefined : `${path} links to ${target}, not ${entry.target}`;
  } catch (cause) {
    return unreadableEntry(path, cause);
  }
};

export type ShippedSourceRead =
  | { readonly kind: 'read'; readonly contents: Buffer }
  | { readonly kind: 'refused'; readonly detail: string };

const openedSourceRefusal = (input: {
  readonly file: string;
  readonly opened: Stats;
  readonly ownerUid: number;
}): string | undefined => {
  const { file, opened, ownerUid } = input;
  if (!opened.isFile()) return `${file} is not a regular file`;
  return opened.uid === ownerUid
    ? undefined
    : `${file} belongs to user ${String(opened.uid)}, and the release belongs to user ${String(ownerUid)}`;
};

export const readShippedSource = (input: {
  readonly file: string;
  readonly ownerUid: number;
}): ShippedSourceRead => {
  const opened = openSync(
    input.file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const refusal = openedSourceRefusal({
      file: input.file,
      opened: fstatSync(opened),
      ownerUid: input.ownerUid,
    });
    return refusal === undefined
      ? { kind: 'read', contents: readFileSync(opened) }
      : { kind: 'refused', detail: refusal };
  } finally {
    closeSync(opened);
  }
};

export type ShippedFiles =
  | { readonly kind: 'release'; readonly root: string }
  | { readonly kind: 'not-a-release'; readonly detail: string };

export const shippedFilesAt = (root: string): ShippedFiles => {
  for (const entry of shippedReleaseEntries) {
    const fault = shippedEntryFault(root, entry);
    if (fault !== undefined) return { kind: 'not-a-release', detail: fault };
  }
  return { kind: 'release', root };
};

export const shippedFilesOfProgram = (program: string): ShippedFiles => {
  const binDirectory = dirname(program);
  if (
    basename(program) !== releaseLauncherProgram ||
    basename(binDirectory) !== releaseBinDirectory
  ) {
    return {
      kind: 'not-a-release',
      detail: `${program} is not the ${shippedProgramPath} of a release folder`,
    };
  }
  return shippedFilesAt(dirname(binDirectory));
};

export type ProgramLayout =
  | { readonly kind: 'release'; readonly program: string; readonly shipped: ShippedFiles }
  | { readonly kind: 'source'; readonly root: string };

const checkoutRootAboveResources = (resourcesModule: string): string =>
  join(dirname(resourcesModule), '..', '..', '..');

const packagedProgramLayout = (): ProgramLayout => {
  const program = realpathSync(process.execPath);
  return { kind: 'release', program, shipped: shippedFilesOfProgram(program) };
};

export const programLayout: ProgramLayout = isSea()
  ? packagedProgramLayout()
  : {
      kind: 'source',
      root: checkoutRootAboveResources(fileURLToPath(import.meta.url)),
    };

export const programFilesRoot = (layout: ProgramLayout): string | undefined => {
  if (layout.kind === 'source') return layout.root;
  return layout.shipped.kind === 'release' ? layout.shipped.root : undefined;
};

const textOfFile = (file: string): string | undefined => {
  try {
    return readFileSync(file, 'utf8');
  } catch (cause) {
    if (isAbsentEntry(cause)) return undefined;
    throw cause;
  }
};

export const packagedText = (key: PackagedTextKey): string | undefined => {
  if (programLayout.kind === 'release') return getAsset(key, 'utf8');
  const source = packagedTexts[key];
  return source.kind === 'module' ? textOfFile(join(programLayout.root, source.path)) : undefined;
};

export const packagedAddonPathIn = (
  layout: ProgramLayout,
  key: PackagedAddonKey,
): string | undefined => {
  const addon = packagedAddons[key];
  if (layout.kind === 'source') {
    return addon.source.kind === 'module' ? join(layout.root, addon.source.path) : undefined;
  }
  if (layout.shipped.kind !== 'release') {
    throw new Error(
      `${layout.program} cannot load ${addon.file}, because ${layout.shipped.detail}. Run the ${shippedProgramPath} of an unpacked Stendar release, which holds every file the release ships beside it.`,
    );
  }
  return join(layout.shipped.root, releaseAddonDirectory, addon.file);
};

export function packagedAddonPath(key: ModuleAddonKey): string;
export function packagedAddonPath(key: PackagedAddonKey): string | undefined;
export function packagedAddonPath(key: PackagedAddonKey): string | undefined {
  return packagedAddonPathIn(programLayout, key);
}
