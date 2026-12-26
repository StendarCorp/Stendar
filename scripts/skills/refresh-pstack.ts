import { execFileSync } from 'node:child_process';
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
  type Dirent,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { basename, dirname, join, normalize, relative, resolve } from 'node:path';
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

const isInside = (path: string, folder: string): boolean =>
  path === normalize(path) && path.startsWith(`${folder}/`) && !path.endsWith('/');

const covers = (folder: string, path: string): boolean => `${path}/`.startsWith(`${folder}/`);

declare const plainPath: unique symbol;
type PlainPath = string & { readonly [plainPath]: true };

const isPlainPath = (path: string): path is PlainPath =>
  isInside(`${vendorRoot}/${path}`, vendorRoot);

function textAt(value: unknown, place: string): string {
  if (typeof value !== 'string') throw new Error(`${manifestFile} needs a text at ${place}.`);
  return value;
}

function listAt(value: unknown, place: string): readonly unknown[] {
  if (!Array.isArray(value)) throw new Error(`${manifestFile} needs a list at ${place}.`);
  return value;
}

const wordsAt = (value: unknown, place: string): readonly string[] =>
  listAt(value, place).map((item) => textAt(item, place));

function pathAt(value: unknown, place: string): PlainPath {
  const path = textAt(value, place);
  if (isPlainPath(path)) return path;
  throw new Error(
    `${manifestFile} needs a plain path inside its folder at ${place}, not ${JSON.stringify(path)}.`,
  );
}

const pathsAt = (value: unknown, place: string): readonly PlainPath[] =>
  listAt(value, place).map((path) => pathAt(path, place));

type Reader<Field> = (value: unknown, place: string) => Field;

function recordAt<Fields>(
  value: unknown,
  place: string,
  read: (take: <Field>(name: string, reader: Reader<Field>) => Field) => Fields,
): Fields {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${manifestFile} needs an object at ${place}.`);
  }
  const unread = new Map<string, unknown>(Object.entries(value));
  const fields = read((name, reader) => {
    const field = unread.get(name);
    unread.delete(name);
    return reader(field, `${place}.${name}`);
  });
  if (unread.size > 0) {
    throw new Error(
      `${manifestFile} holds fields at ${place} that the refresh does not know: ${[...unread.keys()].join(', ')}.`,
    );
  }
  return fields;
}

const optional =
  <Field>(reader: Reader<Field>): Reader<Field | undefined> =>
  (value, place) =>
    value === undefined ? undefined : reader(value, place);

const forbiddenTextAt = (value: unknown, place: string) =>
  listAt(value, place).map((group) =>
    recordAt(group, place, (take) => ({
      paths: take('paths', pathsAt),
      phrases: take('phrases', wordsAt),
    })),
  );

const manifestOf = (value: unknown) =>
  recordAt(value, 'pstack', (take) => ({
    repository: take('repository', textAt),
    ref: take('ref', textAt),
    subdirectory: take('subdirectory', pathAt),
    commit: take('commit', textAt),
    version: take('version', textAt),
    files: take('files', pathsAt),
    exclude: take('exclude', pathsAt),
    skills: take('skills', pathsAt),
    forbiddenNames: take('forbiddenNames', optional(wordsAt)),
    forbiddenText: take('forbiddenText', optional(forbiddenTextAt)),
    unvendored: take('unvendored', optional(pathsAt)),
  }));

export type PstackManifest = Readonly<ReturnType<typeof manifestOf>>;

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

const inAgents = (path: PlainPath): string => `${vendorRoot}/${path}`;

const inSkills = (skill: PlainPath): string => `${vendorRoot}/skills/${skill}`;

export function vendoredPaths(manifest: PstackManifest): string[] {
  return [...manifest.files.map(inAgents), ...manifest.skills.map(inSkills)];
}

const installedPackages = 'node_modules';

function agentFiles(root: string, replaced: readonly string[] = []): string[] {
  const isLeftOut = (folder: string): boolean =>
    !replaced.some((path) => covers(path, folder)) && holdsInstalledPackages(root, folder);
  const files: string[] = [];
  const others: string[] = [];
  const visit = (folder: string, entries: readonly Dirent[]): void => {
    for (const entry of entries) {
      const path = join(folder, entry.name);
      if (!entry.isDirectory()) (entry.isFile() ? files : others).push(path);
      else if (!isLeftOut(path)) {
        visit(path, readdirSync(join(root, path), { withFileTypes: true }));
      }
    }
  };
  visit(
    '',
    readdirSync(root, { withFileTypes: true }).filter(({ name }) => name === vendorRoot),
  );
  if (others.length > 0) {
    throw new Error(
      `${vendorRoot} may hold only files and folders, and these are links or something else: ${others.join(', ')}.`,
    );
  }
  return files.sort();
}

function holdsInstalledPackages(root: string, folder: string): boolean {
  if (basename(folder) !== installedPackages) return false;
  const ignored = ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory'];
  try {
    return git(['--literal-pathspecs', ...ignored, '-z', '--', folder], root) === `${folder}/\0`;
  } catch {
    return false;
  }
}

export interface VendoredFiles {
  readonly manifest: PstackManifest;
  readonly files: readonly string[];
}

export function readVendored(root: string): VendoredFiles {
  const files = agentFiles(root);
  const manifest = manifestOf(JSON.parse(readFileSync(join(root, manifestFile), 'utf8')));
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
  const installed = vendoredPaths(manifest).filter((path) =>
    path.toLowerCase().split('/').includes(installedPackages),
  );
  if (installed.length > 0) {
    throw new Error(
      `${manifestFile} lists paths in a ${installedPackages} folder, where only installed packages belong: ${installed.join(', ')}.`,
    );
  }
  return { manifest, files };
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
  { manifest, files } = readVendored(root),
): { readonly file: string; readonly phrase: string }[] {
  return (manifest.forbiddenText ?? []).flatMap(({ paths, phrases }) =>
    paths.map(inAgents).flatMap((path) => {
      const covered = files.filter((file) => covers(path, file));
      if (covered.length === 0) {
        throw new Error(
          `${manifestFile} forbids text under ${path}, which holds no file. Correct the path or remove it.`,
        );
      }
      return covered.flatMap((file) => {
        const text = readFileSync(join(root, file), 'utf8');
        return phrases
          .filter((phrase) => phraseIn(text, phrase))
          .map((phrase) => ({ file, phrase }));
      });
    }),
  );
}

export function findForbiddenNames(
  root: string,
  { manifest, files } = readVendored(root),
): { readonly file: string; readonly name: string }[] {
  const { forbiddenNames = [] } = manifest;
  return vendoredPaths(manifest).flatMap((path) =>
    files
      .filter((file) => covers(path, file))
      .flatMap((file) =>
        namesIn(readFileSync(join(root, file), 'utf8'), forbiddenNames).map((name) => ({
          file,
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
  const { manifest } = readVendored(root);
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

function requireUpstreamFiles(checkout: string, commit: string, manifest: PstackManifest): void {
  const inUpstream = (path: string): string => `${manifest.subdirectory}/${path}`;
  const vendored = vendoredPaths(manifest).map((path) => relative(vendorRoot, path));
  const taken = [...vendored, 'plugin.json'].map(inUpstream);
  const excluded = manifest.exclude.map(inUpstream);
  const entries = git(['ls-tree', '-r', '-z', commit, '--', manifest.subdirectory], checkout)
    .split('\0')
    .filter(Boolean)
    .map((entry) => ({
      file: entry.startsWith('100'),
      path: entry.slice(entry.indexOf('\t') + 1),
    }))
    .filter(({ path }) => taken.some((wanted) => covers(wanted, path) || covers(path, wanted)));
  const copied = entries.filter(({ path }) => !excluded.some((exclude) => covers(exclude, path)));
  const links = copied.filter(({ file }) => !file).map(({ path }) => JSON.stringify(path));
  if (links.length > 0) {
    throw new Error(
      `Upstream ${commit} holds links where the refresh takes only files: ${links.join(', ')}.`,
    );
  }
  const missing = vendored.filter(
    (path) => !copied.some((entry) => covers(inUpstream(path), entry.path)),
  );
  if (missing.length > 0) {
    throw new Error(
      `${manifestFile} lists paths that upstream no longer has, or that its exclude list leaves empty: ${missing.join(', ')}. Correct the lists or pick another ref.`,
    );
  }
  const settings = copied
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

const readPatches = (root: string, files: readonly string[]): Patch[] =>
  files
    .filter((file) => dirname(file) === patchDirectory && file.endsWith('.patch'))
    .map((file) => ({ file, content: readFileSync(join(root, file)) }));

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
    const files = agentFiles(root, vendoredPaths(manifest));
    problem = 'The wording check failed.';
    requireWording(root, { manifest, files });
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

function requireWording(root: string, vendored: VendoredFiles): void {
  const hits = findForbiddenText(root, vendored);
  if (hits.length > 0) {
    throw new Error(
      `Upstream brings back text that clashes with Stendar's delivery rules: ${hits.map(({ file, phrase }) => `"${phrase}" in ${file}`).join(', ')}. Extend the patch in ${patchDirectory} that tailors that file, then run the refresh again.`,
    );
  }
  const names = findForbiddenNames(root, vendored);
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
  const { manifest, files } = readVendored(root);
  const patches = readPatches(root, files);
  requirePatchesInside(root, patches, vendoredPaths(manifest));
  return withUpstream(repository ?? manifest.repository, (checkout) => {
    const revision = recorded ? manifest.commit : (ref ?? `origin/${manifest.ref}`);
    const commit = git(
      ['rev-parse', '--verify', '--end-of-options', `${revision}^{commit}`],
      checkout,
    );
    requireOnBranch(checkout, commit, manifest.ref);
    requireUpstreamFiles(checkout, commit, manifest);
    writeUpstreamFiles(['checkout', '--quiet', '--detach', commit], checkout);
    const folder = join(checkout, manifest.subdirectory);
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
