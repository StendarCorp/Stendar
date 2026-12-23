import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
  type Dirent,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { dirname, join, normalize, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { withoutRepositoryEnvironment } from '../security/git-environment.ts';

const manifestFile = '.agents/pstack.json';
const vendorRoot = '.agents';
const patchDirectory = '.agents/patches';
const formatterConfig = '.oxfmtrc.json';
const toolSettings = /\/\.|\.config\./iu;
const emptyTree = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

const refreshInputs = [
  '.agents',
  '.editorconfig',
  '.gitattributes',
  '.github/workflows/ci.yml',
  '.gitignore',
  formatterConfig,
  'pnpm-workspace.yaml',
  'scripts/security/git-environment.ts',
  'scripts/skills',
];

const formatter = (): string =>
  join(dirname(createRequire(import.meta.url).resolve('oxfmt/package.json')), 'bin', 'oxfmt');

export interface ForbiddenTextGroup {
  readonly paths: readonly string[];
  readonly phrases: readonly string[];
}

export interface PstackManifest {
  readonly repository: string;
  readonly ref: string;
  readonly subdirectory: string;
  readonly commit: string;
  readonly version: string;
  readonly files: readonly string[];
  readonly exclude: readonly string[];
  readonly skills: readonly string[];
  readonly unvendored?: readonly string[];
  readonly forbiddenText?: readonly ForbiddenTextGroup[];
  readonly forbiddenNames?: readonly string[];
}

const isStringArray = (value: unknown): value is readonly string[] =>
  Array.isArray(value) && value.every((item) => typeof item === 'string');

const isInside = (path: string, folder: string): boolean =>
  path === normalize(path) && path.startsWith(`${folder}/`) && !path.endsWith('/');

const covers = (folder: string, path: string): boolean => `${path}/`.startsWith(`${folder}/`);

const isForbiddenTextGroup = (value: unknown): value is ForbiddenTextGroup =>
  typeof value === 'object' &&
  value !== null &&
  'paths' in value &&
  isStringArray(value.paths) &&
  'phrases' in value &&
  isStringArray(value.phrases);

const isOptionalForbiddenText = (value: object): boolean =>
  !('forbiddenText' in value) ||
  (Array.isArray(value.forbiddenText) && value.forbiddenText.every(isForbiddenTextGroup));

const isPstackManifest = (value: unknown): value is PstackManifest =>
  typeof value === 'object' &&
  value !== null &&
  'repository' in value &&
  typeof value.repository === 'string' &&
  'ref' in value &&
  typeof value.ref === 'string' &&
  'subdirectory' in value &&
  typeof value.subdirectory === 'string' &&
  'commit' in value &&
  typeof value.commit === 'string' &&
  'version' in value &&
  typeof value.version === 'string' &&
  'files' in value &&
  isStringArray(value.files) &&
  'exclude' in value &&
  isStringArray(value.exclude) &&
  'skills' in value &&
  isStringArray(value.skills) &&
  (!('unvendored' in value) || isStringArray(value.unvendored)) &&
  (!('forbiddenNames' in value) || isStringArray(value.forbiddenNames)) &&
  isOptionalForbiddenText(value);

function forbiddenTextOf(manifest: unknown): readonly ForbiddenTextGroup[] {
  if (typeof manifest !== 'object' || manifest === null || !isOptionalForbiddenText(manifest)) {
    throw new Error(
      `${manifestFile} has a forbiddenText list that is not a list of path and phrase groups`,
    );
  }
  return 'forbiddenText' in manifest && Array.isArray(manifest.forbiddenText)
    ? manifest.forbiddenText.filter(isForbiddenTextGroup)
    : [];
}

function versionOf(plugin: unknown): string {
  if (
    typeof plugin !== 'object' ||
    plugin === null ||
    !('version' in plugin) ||
    typeof plugin.version !== 'string' ||
    !/^[\w.+-]+$/u.test(plugin.version)
  ) {
    throw new Error('the upstream plugin.json has no plain version string');
  }
  return plugin.version;
}

export interface UpstreamOptions {
  readonly repository?: string | undefined;
  readonly ref?: string | undefined;
}

function git(args: readonly string[], cwd?: string, input?: Uint8Array): string {
  return execFileSync('git', args, {
    cwd,
    env: withoutRepositoryEnvironment(process.env),
    encoding: 'utf8',
    input,
    stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
  }).trim();
}

function writeUpstreamFiles(args: readonly string[], cwd?: string): void {
  git(
    [
      `--attr-source=${emptyTree}`,
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'core.symlinks=false',
      '-c',
      'submodule.recurse=false',
      ...args,
    ],
    cwd,
  );
}

function format(root: string, paths: readonly string[]): void {
  execFileSync(process.execPath, [formatter(), '--config', formatterConfig, ...paths], {
    cwd: root,
    stdio: ['ignore', 'ignore', 'pipe'],
  });
}

export function readManifest(root: string): PstackManifest {
  const manifest: unknown = JSON.parse(readFileSync(join(root, manifestFile), 'utf8'));
  if (!isPstackManifest(manifest)) {
    throw new Error(`${manifestFile} does not have the shape of a pstack manifest`);
  }
  const outside = [
    ...vendoredPaths(manifest),
    ...[manifest.subdirectory, ...manifest.exclude].map((path) => `${vendorRoot}/${path}`),
  ].filter((path) => !isInside(path, vendorRoot));
  if (outside.length > 0) {
    throw new Error(
      `${manifestFile} lists paths that are not plain paths inside their folder: ${outside.join(', ')}.`,
    );
  }
  const inputs = vendoredPaths(manifest).filter((path) =>
    [manifestFile, patchDirectory].some(
      (input) => covers(path.toLowerCase(), input) || covers(input, path.toLowerCase()),
    ),
  );
  if (inputs.length > 0) {
    throw new Error(
      `${manifestFile} lists paths that hold the refresh's own inputs: ${inputs.join(', ')}.`,
    );
  }
  return manifest;
}

export function vendoredPaths(manifest: PstackManifest): string[] {
  return [
    ...manifest.files.map((file) => `${vendorRoot}/${file}`),
    ...manifest.skills.map((skill) => `${vendorRoot}/skills/${skill}`),
  ];
}

function filesUnder(path: string): string[] {
  if (!existsSync(path)) return [];
  if (!statSync(path).isDirectory()) return [path];
  return readdirSync(path)
    .sort()
    .flatMap((entry) => filesUnder(join(path, entry)));
}

const escaped = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');

const wordCharacter = /\w/u;

function phraseIn(text: string, phrase: string): boolean {
  const start = wordCharacter.test(phrase.at(0) ?? '') ? '(?<!\\w)' : '';
  const end = wordCharacter.test(phrase.at(-1) ?? '') ? 's?(?!\\w)' : '';
  return new RegExp(`${start}${escaped(phrase)}${end}`, 'iu').test(text);
}

export function namesIn(text: string, names: readonly string[]): string[] {
  return names.filter((name) =>
    new RegExp(`(?<![a-z0-9-])${escaped(name)}(?![a-z0-9])`, 'iu').test(text),
  );
}

export function findForbiddenText(
  root: string,
  manifest: unknown = JSON.parse(readFileSync(join(root, manifestFile), 'utf8')),
): { readonly file: string; readonly phrase: string }[] {
  return forbiddenTextOf(manifest).flatMap(({ paths, phrases }) =>
    paths.flatMap((path) =>
      filesUnder(join(root, vendorRoot, path)).flatMap((file) => {
        const text = readFileSync(file, 'utf8');
        return phrases
          .filter((phrase) => phraseIn(text, phrase))
          .map((phrase) => ({ file: relative(root, file), phrase }));
      }),
    ),
  );
}

export function findForbiddenNames(
  root: string,
  manifest = readManifest(root),
): { readonly file: string; readonly name: string }[] {
  const { forbiddenNames = [] } = manifest;
  return vendoredPaths(manifest).flatMap((path) =>
    filesUnder(join(root, path)).flatMap((file) =>
      namesIn(readFileSync(file, 'utf8'), forbiddenNames).map((name) => ({
        file: relative(root, file),
        name,
      })),
    ),
  );
}

function removeFolder(path: string): void {
  try {
    rmSync(path, { recursive: true, force: true });
  } catch (error) {
    process.stderr.write(`Could not remove the temporary folder ${path}: ${String(error)}\n`);
  }
}

function withUpstream<Result>(repository: string, work: (checkout: string) => Result): Result {
  const checkout = mkdtempSync(join(tmpdir(), 'pstack-upstream-'));
  try {
    writeUpstreamFiles([
      'clone',
      '--quiet',
      '--filter=blob:none',
      '--no-checkout',
      repository,
      checkout,
    ]);
    return work(checkout);
  } finally {
    removeFolder(checkout);
  }
}

function upstreamTree(checkout: string, revision: string, subdirectory: string): string {
  return git(['rev-parse', `${revision}:${subdirectory}`], checkout);
}

export function checkUpstream(
  root: string,
  { repository, ref }: UpstreamOptions = {},
): {
  readonly recorded: string;
  readonly version: string;
  readonly head: string;
  readonly moved: boolean;
} {
  const manifest = readManifest(root);
  return withUpstream(repository ?? manifest.repository, (checkout) => {
    const head = git(['rev-parse', ref ?? `origin/${manifest.ref}`], checkout);
    const moved =
      upstreamTree(checkout, manifest.commit, manifest.subdirectory) !==
      upstreamTree(checkout, head, manifest.subdirectory);
    return { recorded: manifest.commit, version: manifest.version, head, moved };
  });
}

function requireOnBranch(checkout: string, commit: string, branch: string): void {
  try {
    git(['merge-base', '--is-ancestor', commit, `origin/${branch}`], checkout);
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'status' in error && error.status === 1) {
      throw new Error(`${commit} is not on the upstream branch ${branch}.`, { cause: error });
    }
    throw error;
  }
}

function requirePlainFiles(checkout: string, commit: string, manifest: PstackManifest): void {
  const inUpstream = (path: string): string => `${manifest.subdirectory}/${path}`;
  const excluded = manifest.exclude.map(inUpstream);
  const taken = [
    ...vendoredPaths(manifest).map((path) => relative(vendorRoot, path)),
    'plugin.json',
  ];
  const entries = git(['ls-tree', '-r', '-z', commit, '--', manifest.subdirectory], checkout)
    .split('\0')
    .filter(Boolean)
    .map((entry) => ({
      file: entry.startsWith('100'),
      path: entry.slice(entry.indexOf('\t') + 1),
    }))
    .filter(({ path }) =>
      taken.map(inUpstream).some((wanted) => covers(wanted, path) || covers(path, wanted)),
    )
    .filter(({ path }) => !excluded.some((exclude) => covers(exclude, path)));
  const links = entries.filter(({ file }) => !file).map(({ path }) => JSON.stringify(path));
  if (links.length > 0) {
    throw new Error(
      `Upstream ${commit} holds links where the refresh takes only files: ${links.join(', ')}.`,
    );
  }
  const settings = entries
    .filter(({ path }) => toolSettings.test(path.slice(manifest.subdirectory.length)))
    .map(({ path }) => JSON.stringify(path));
  if (settings.length > 0) {
    throw new Error(
      `Upstream ${commit} holds settings files that tools read by themselves: ${settings.join(', ')}. List them under exclude in ${manifestFile}.`,
    );
  }
}

interface Patch {
  readonly file: string;
  readonly content: Uint8Array;
}

function readPatches(root: string): Patch[] {
  if (!existsSync(join(root, patchDirectory))) return [];
  return readdirSync(join(root, patchDirectory))
    .filter((file) => file.endsWith('.patch'))
    .sort()
    .map((file) => `${patchDirectory}/${file}`)
    .map((file) => ({ file, content: readFileSync(join(root, file)) }));
}

function requirePatchesInside(
  root: string,
  patches: readonly Patch[],
  folders: readonly string[],
): void {
  for (const { file, content } of patches) {
    const outside = [[], ['--reverse']]
      .flatMap((direction) =>
        git(['apply', ...direction, '--numstat', '-z', '-'], root, content)
          .split('\0')
          .filter(Boolean)
          .map((entry) => entry.split('\t').slice(2).join('\t')),
      )
      .filter((path) => !folders.some((folder) => path === folder || isInside(path, folder)));
    if (outside.length > 0) {
      throw new Error(
        `${file} names files outside the vendored paths: ${[...new Set(outside)].join(', ')}.`,
      );
    }
  }
}

function otherThanFiles(folder: string, entries: readonly Dirent[]): string[] {
  return entries.flatMap((entry) => {
    const path = join(folder, entry.name);
    if (entry.isDirectory())
      return otherThanFiles(path, readdirSync(path, { withFileTypes: true }));
    return entry.isFile() ? [] : [path];
  });
}

function requireFilesAndFolders(root: string): void {
  const top = readdirSync(root, { withFileTypes: true }).filter(({ name }) => name === vendorRoot);
  const others = otherThanFiles(root, top).map((path) => relative(root, path));
  if (others.length > 0) {
    throw new Error(
      `The refresh works only on files and folders, and these are links or something else: ${others.join(', ')}.`,
    );
  }
}

interface Vendored {
  readonly commit: string;
  readonly version: string;
  readonly patches: string[];
}

function replaceVendored(
  root: string,
  manifest: PstackManifest,
  patches: readonly Patch[],
  upstream: { readonly folder: string; readonly commit: string; readonly version: string },
): void {
  const { folder, commit, version } = upstream;
  const excluded = manifest.exclude.map((path) => join(folder, path));
  let problem = '';
  try {
    for (const path of vendoredPaths(manifest)) {
      problem = `Copying ${path} failed.`;
      rmSync(join(root, path), { recursive: true, force: true });
      cpSync(join(folder, relative(vendorRoot, path)), join(root, path), {
        recursive: true,
        filter: (source) => !excluded.some((exclude) => covers(exclude, source)),
      });
    }
    problem = 'Formatting the upstream files failed.';
    format(root, vendoredPaths(manifest));
    for (const { file, content } of patches) {
      problem = `${file} no longer applies to upstream ${commit}. Rewrite the patch against the new text, then run the refresh again.`;
      git(['apply', '--whitespace=nowarn', '-'], root, content);
    }
    problem = 'The patches left more than files and folders.';
    requireFilesAndFolders(root);
    problem = 'The wording check failed.';
    requireWording(root, manifest);
    problem = `Recording the upstream commit in ${manifestFile} failed.`;
    writeFileSync(
      join(root, manifestFile),
      `${JSON.stringify({ ...manifest, commit, version }, null, 2)}\n`,
    );
    format(root, [manifestFile]);
  } catch (error) {
    throw new Error(
      `${problem} This checkout now holds an unfinished refresh, which CI refuses to merge. ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}

function requireWording(root: string, manifest: PstackManifest): void {
  const hits = findForbiddenText(root, manifest);
  if (hits.length > 0) {
    throw new Error(
      `Upstream brings back text that clashes with Stendar's delivery rules: ${hits.map(({ file, phrase }) => `"${phrase}" in ${file}`).join(', ')}. Extend the patch in ${patchDirectory} that tailors that file, then run the refresh again.`,
    );
  }
  const names = findForbiddenNames(root, manifest);
  if (names.length > 0) {
    throw new Error(
      `Upstream names another agent tool or its review bot: ${names.map(({ file, name }) => `"${name}" in ${file}`).join(', ')}. Extend the wording patch in ${patchDirectory} so that file describes the step for any agent tool, then run the refresh again.`,
    );
  }
}

export function refreshPstack(
  root: string,
  { repository, ref, recorded }: UpstreamOptions & { readonly recorded?: boolean } = {},
): Vendored {
  requireFilesAndFolders(root);
  const manifest = readManifest(root);
  const patches = readPatches(root);
  requirePatchesInside(root, patches, vendoredPaths(manifest));
  return withUpstream(repository ?? manifest.repository, (checkout) => {
    const revision = recorded ? manifest.commit : (ref ?? `origin/${manifest.ref}`);
    const commit = git(
      ['rev-parse', '--verify', '--end-of-options', `${revision}^{commit}`],
      checkout,
    );
    requireOnBranch(checkout, commit, manifest.ref);
    requirePlainFiles(checkout, commit, manifest);
    writeUpstreamFiles(['checkout', '--quiet', '--detach', commit], checkout);
    const folder = join(checkout, manifest.subdirectory);
    const missing = vendoredPaths(manifest)
      .map((path) => relative(vendorRoot, path))
      .filter((path) => !existsSync(join(folder, path)));
    if (missing.length > 0) {
      throw new Error(
        `${manifestFile} lists paths that upstream no longer has: ${missing.join(', ')}. Remove them from the manifest or pick another ref.`,
      );
    }
    const version = versionOf(JSON.parse(readFileSync(join(folder, 'plugin.json'), 'utf8')));
    replaceVendored(root, manifest, patches, { folder, commit, version });
    return { commit, version, patches: patches.map(({ file }) => file) };
  });
}

function uncommitted(root: string): string {
  return [
    git(['status', '--porcelain', '--untracked-files=all'], root),
    git(['ls-files', '--others', '--ignored', '--exclude-standard', '--', vendorRoot], root),
  ]
    .filter(Boolean)
    .join('\n');
}

function verifyPstack(
  root: string,
  { repository }: UpstreamOptions = {},
): { readonly commit: string; readonly difference: string } {
  const before = uncommitted(root);
  if (before) {
    throw new Error(
      `The check runs the refresh in this checkout, so commit or remove these files first:\n${before}`,
    );
  }
  const { commit } = refreshPstack(root, { repository, recorded: true });
  return { commit, difference: uncommitted(root) };
}

function inputsChangedSince(root: string, base: string): boolean {
  return git(['diff', '--name-only', base, 'HEAD', '--', ...refreshInputs], root) !== '';
}

function option(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index < 0 ? undefined : args[index + 1];
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const root = process.cwd();
  const repository = option(args, '--repository');
  const ref = option(args, '--ref');
  if (args.includes('--check')) {
    const result = checkUpstream(root, { repository, ref });
    if (result.moved) {
      process.stderr.write(
        `pstack upstream moved: ${manifestFile} records ${result.version} at ${result.recorded}, and upstream is now at ${result.head}. Run pnpm skills:refresh-pstack, review the diff, and open a pull request.\n`,
      );
      process.exitCode = 1;
    } else {
      process.stdout.write(`pstack ${result.version} at ${result.recorded} matches upstream.\n`);
    }
  } else if (args.includes('--verify')) {
    const since = option(args, '--since');
    if (since && !inputsChangedSince(root, since)) {
      process.stdout.write(`Nothing that decides the vendored pstack changed since ${since}.\n`);
    } else {
      const { commit, difference } = verifyPstack(root, { repository });
      if (difference) {
        process.stderr.write(
          `Running the refresh again at upstream ${commit} changes these files:\n${difference}\nCommit a finished refresh, or record the edit in ${patchDirectory}.\n`,
        );
        process.exitCode = 1;
      } else {
        process.stdout.write(
          `The vendored pstack equals upstream ${commit} with the Stendar patches applied.\n`,
        );
      }
    }
  } else {
    const result = refreshPstack(root, { repository, ref });
    process.stdout.write(
      `Vendored pstack ${result.version} at ${result.commit} and applied ${result.patches.length} Stendar patches.\n`,
    );
  }
}
