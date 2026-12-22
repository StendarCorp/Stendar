import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { dirname, join, normalize, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { withoutRepositoryEnvironment } from '../security/git-environment.ts';

const manifestFile = '.agents/pstack.json';
const vendorRoot = '.agents';
const previousRoot = '.agents.previous';
const patchDirectory = '.agents/patches';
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
    typeof plugin.version !== 'string'
  ) {
    throw new Error('the upstream plugin.json has no version string');
  }
  return plugin.version;
}

export interface UpstreamOptions {
  readonly repository?: string | undefined;
  readonly ref?: string | undefined;
}

function git(args: readonly string[], cwd?: string): string {
  return execFileSync('git', args, {
    cwd,
    env: withoutRepositoryEnvironment(process.env),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

export function readManifest(root: string): PstackManifest {
  const manifest: unknown = JSON.parse(readFileSync(join(root, manifestFile), 'utf8'));
  if (!isPstackManifest(manifest)) {
    throw new Error(`${manifestFile} does not have the shape of a pstack manifest`);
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
): { readonly file: string; readonly phrase: string }[] {
  const forbiddenText = forbiddenTextOf(JSON.parse(readFileSync(join(root, manifestFile), 'utf8')));
  return forbiddenText.flatMap(({ paths, phrases }) =>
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
): { readonly file: string; readonly name: string }[] {
  const manifest = readManifest(root);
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

function discard(folder: string): void {
  try {
    rmSync(folder, { recursive: true, force: true });
  } catch (error) {
    process.stderr.write(
      `${folder} is no longer needed but could not be removed. Delete it. ${String(error)}\n`,
    );
  }
}

function withTemporaryFolder<Result>(
  parent: string,
  prefix: string,
  work: (folder: string) => Result,
): Result {
  const folder = mkdtempSync(join(parent, prefix));
  try {
    return work(folder);
  } finally {
    discard(folder);
  }
}

function withUpstream<Result>(repository: string, work: (checkout: string) => Result): Result {
  return withTemporaryFolder(tmpdir(), 'pstack-upstream-', (checkout) => {
    git(['clone', '--quiet', '--filter=blob:none', '--no-checkout', repository, checkout]);
    return work(checkout);
  });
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

function patchFiles(root: string): string[] {
  const directory = join(root, patchDirectory);
  if (!existsSync(directory)) return [];
  return readdirSync(directory)
    .filter((file) => file.endsWith('.patch'))
    .sort()
    .map((file) => join(directory, file));
}

type Snapshot = ReadonlyMap<string, string>;

function snapshot(folder: string): Snapshot {
  return new Map(
    readdirSync(folder, { recursive: true, withFileTypes: true }).map((entry) => {
      const path = join(entry.parentPath, entry.name);
      const content = entry.isFile() ? readFileSync(path, 'base64') : '';
      return [join(vendorRoot, relative(folder, path)), `${lstatSync(path).mode} ${content}`];
    }),
  );
}

function refuseChanges(before: Snapshot, after: Snapshot): void {
  const changed = [...new Set([...before.keys(), ...after.keys()])].filter(
    (path) => before.get(path) !== after.get(path),
  );
  if (changed.length > 0) {
    throw new Error(
      `These paths changed while the refresh ran: ${changed.join(', ')}. The refresh kept them and replaced nothing. Run it again.`,
    );
  }
}

function refuseLinks(staged: string): void {
  const links = readdirSync(staged, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isSymbolicLink())
    .map((entry) => relative(staged, join(entry.parentPath, entry.name)));
  if (links.length > 0) {
    throw new Error(
      `The refresh never writes through a link, and these paths are links: ${links.join(', ')}. Replace each with a regular file or folder, or leave it out of the manifest or the patch, then run the refresh again.`,
    );
  }
}

function swapIn(root: string, staged: string, before: Snapshot): void {
  const current = join(root, vendorRoot);
  const previous = join(root, previousRoot);
  renameSync(current, previous);
  try {
    refuseChanges(before, snapshot(previous));
    renameSync(join(staged, vendorRoot), current);
  } catch (error) {
    try {
      renameSync(previous, current);
    } catch (restoreError) {
      throw new Error(
        `The new ${vendorRoot} could not be moved in, and the original could not be moved back. The original is complete in ${previous}. Rename it to ${current}. The first failure was: ${String(error)}`,
        { cause: restoreError },
      );
    }
    throw error;
  }
  discard(previous);
}

export interface RefreshResult {
  readonly commit: string;
  readonly version: string;
  readonly patches: string[];
}

export function refreshPstack(checkout: string, options: UpstreamOptions = {}): RefreshResult {
  const root = resolve(checkout);
  if (existsSync(join(root, previousRoot))) {
    throw new Error(
      `${previousRoot} is left from an earlier refresh. If ${vendorRoot} is missing, rename ${previousRoot} to ${vendorRoot}. Otherwise delete ${previousRoot}. Then run the refresh again.`,
    );
  }
  return withTemporaryFolder(root, '.agents.refresh-', (staged) => {
    const before = snapshot(join(root, vendorRoot));
    const result = buildVendoredTree(root, staged, options);
    swapIn(root, staged, before);
    return result;
  });
}

function buildVendoredTree(
  root: string,
  staged: string,
  { repository, ref }: UpstreamOptions,
): RefreshResult {
  const manifest = readManifest(root);
  const outside = vendoredPaths(manifest).filter(
    (path) => !normalize(path).startsWith(`${vendorRoot}/`),
  );
  if (outside.length > 0) {
    throw new Error(
      `${manifestFile} lists paths that lead out of ${vendorRoot}: ${outside.join(', ')}. Correct them, then run the refresh again.`,
    );
  }
  cpSync(join(root, vendorRoot), join(staged, vendorRoot), {
    recursive: true,
    verbatimSymlinks: true,
  });
  refuseLinks(staged);
  return withUpstream(repository ?? manifest.repository, (checkout) => {
    const revision = ref ?? `origin/${manifest.ref}`;
    git(['checkout', '--quiet', '--detach', revision], checkout);
    const upstream = join(checkout, manifest.subdirectory);
    const excluded = manifest.exclude.map((path) => resolve(upstream, path));
    const missing = vendoredPaths(manifest)
      .map((path) => relative(vendorRoot, path))
      .filter((path) => !existsSync(join(upstream, path)));
    if (missing.length > 0) {
      throw new Error(
        `${manifestFile} lists paths that upstream no longer has: ${missing.join(', ')}. Remove them from the manifest or pick another ref.`,
      );
    }
    for (const path of vendoredPaths(manifest)) {
      const target = join(staged, path);
      rmSync(target, { recursive: true, force: true });
      cpSync(join(upstream, relative(vendorRoot, path)), target, {
        recursive: true,
        filter: (source) =>
          !excluded.some(
            (exclude) => resolve(source) === exclude || resolve(source).startsWith(`${exclude}/`),
          ),
      });
      refuseLinks(staged);
    }
    execFileSync(process.execPath, [formatter(), ...vendoredPaths(manifest)], {
      cwd: staged,
      stdio: 'ignore',
    });
    git(['init', '--quiet'], staged);
    for (const patch of patchFiles(root)) {
      try {
        git(['apply', '--whitespace=nowarn', patch], staged);
      } catch (error) {
        throw new Error(
          `${relative(root, patch)} no longer applies to upstream ${revision}. Rewrite the patch against the new text, then run the refresh again.`,
          { cause: error },
        );
      }
    }
    refuseLinks(staged);
    const hits = findForbiddenText(staged);
    if (hits.length > 0) {
      throw new Error(
        `Upstream ${revision} brings back text that clashes with Stendar's delivery rules: ${hits.map(({ file, phrase }) => `"${phrase}" in ${file}`).join(', ')}. Extend the patch in ${patchDirectory} that tailors that file, then run the refresh again.`,
      );
    }
    const names = findForbiddenNames(staged);
    if (names.length > 0) {
      throw new Error(
        `Upstream ${revision} names another agent tool or its review bot: ${names.map(({ file, name }) => `"${name}" in ${file}`).join(', ')}. Extend the wording patch in ${patchDirectory} so that file describes the step for any agent tool, then run the refresh again.`,
      );
    }
    const commit = git(['rev-parse', 'HEAD'], checkout);
    const version = versionOf(JSON.parse(readFileSync(join(upstream, 'plugin.json'), 'utf8')));
    writeFileSync(
      join(staged, manifestFile),
      `${JSON.stringify({ ...manifest, commit, version }, null, 2)}\n`,
    );
    execFileSync(process.execPath, [formatter(), manifestFile], { cwd: staged, stdio: 'ignore' });
    return { commit, version, patches: patchFiles(root).map((file) => relative(root, file)) };
  });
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
  } else {
    const result = refreshPstack(root, { repository, ref });
    process.stdout.write(
      `Vendored pstack ${result.version} at ${result.commit} and applied ${result.patches.length} Stendar patches.\n`,
    );
  }
}
