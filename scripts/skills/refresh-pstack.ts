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
} from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { dirname, join, normalize, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { withoutRepositoryEnvironment } from '../security/git-environment.ts';

const manifestFile = '.agents/pstack.json';
const vendorRoot = '.agents';
const patchDirectory = '.agents/patches';
const unfinished =
  'Until then this checkout holds an unfinished refresh, which CI refuses to merge.';

const refreshInputs = [
  '.agents',
  '.editorconfig',
  '.gitattributes',
  '.github/workflows/ci.yml',
  '.gitignore',
  '.oxfmtrc.json',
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
  const outside = [
    ...vendoredPaths(manifest),
    ...[manifest.subdirectory, ...manifest.exclude].map((path) => `${vendorRoot}/${path}`),
  ].filter((path) => !isInside(path, vendorRoot));
  if (outside.length > 0) {
    throw new Error(
      `${manifestFile} lists paths that are not plain paths inside their folder: ${outside.join(', ')}.`,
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

function withUpstream<Result>(repository: string, work: (checkout: string) => Result): Result {
  const checkout = mkdtempSync(join(tmpdir(), 'pstack-upstream-'));
  try {
    git([
      'clone',
      '--quiet',
      '--filter=blob:none',
      '--no-checkout',
      '--config',
      'core.symlinks=false',
      repository,
      checkout,
    ]);
    return work(checkout);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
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

function requireOnBranch(checkout: string, revision: string, branch: string): void {
  try {
    git(['merge-base', '--is-ancestor', revision, `origin/${branch}`], checkout);
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'status' in error && error.status === 1) {
      throw new Error(`${revision} is not on the upstream branch ${branch}.`, { cause: error });
    }
    throw error;
  }
}

function refuseLinks(checkout: string, revision: string, manifest: PstackManifest): void {
  const covers = (folder: string, path: string): boolean => `${path}/`.startsWith(`${folder}/`);
  const excluded = manifest.exclude.map((path) => `${manifest.subdirectory}/${path}`);
  const taken = [
    ...vendoredPaths(manifest).map((path) => relative(vendorRoot, path)),
    'plugin.json',
  ].map((path) => `${manifest.subdirectory}/${path}`);
  const links = git(['ls-tree', '-r', '-z', revision, '--', manifest.subdirectory], checkout)
    .split('\0')
    .filter((entry) => entry && !entry.startsWith('100'))
    .map((entry) => entry.slice(entry.indexOf('\t') + 1))
    .filter((link) => taken.some((path) => covers(path, link) || covers(link, path)))
    .filter((link) => !excluded.some((path) => covers(path, link)));
  if (links.length > 0) {
    throw new Error(
      `Upstream ${revision} holds links where the refresh takes only files: ${links.join(', ')}.`,
    );
  }
}

function patchFiles(root: string): string[] {
  const directory = join(root, patchDirectory);
  if (!existsSync(directory)) return [];
  return readdirSync(directory)
    .filter((file) => file.endsWith('.patch'))
    .sort()
    .map((file) => join(directory, file));
}

function refusePatchesOutside(root: string, folders: readonly string[]): void {
  for (const patch of patchFiles(root)) {
    const outside = [[], ['--reverse']]
      .flatMap((direction) =>
        git(['apply', ...direction, '--numstat', '-z', patch], root)
          .split('\0')
          .filter(Boolean)
          .map((entry) => entry.split('\t').slice(2).join('\t')),
      )
      .filter((path) => !folders.some((folder) => path === folder || isInside(path, folder)));
    if (outside.length > 0) {
      throw new Error(
        `${relative(root, patch)} names files outside the vendored paths: ${[...new Set(outside)].join(', ')}.`,
      );
    }
  }
}

function refuseOwnLinks(root: string): void {
  const links = readdirSync(root, { withFileTypes: true })
    .filter(({ name }) => name === vendorRoot)
    .concat(readdirSync(join(root, vendorRoot), { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isSymbolicLink())
    .map(({ parentPath, name }) => relative(root, join(parentPath, name)));
  if (links.length > 0) {
    throw new Error(
      `The refresh writes only through real folders, and these are links: ${links.join(', ')}.`,
    );
  }
}

export function refreshPstack(
  root: string,
  { repository, ref }: UpstreamOptions = {},
): { readonly commit: string; readonly version: string; readonly patches: string[] } {
  const manifest = readManifest(root);
  refusePatchesOutside(root, vendoredPaths(manifest));
  refuseOwnLinks(root);
  return withUpstream(repository ?? manifest.repository, (checkout) => {
    const revision = ref ?? `origin/${manifest.ref}`;
    requireOnBranch(checkout, revision, manifest.ref);
    refuseLinks(checkout, revision, manifest);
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
      const target = join(root, path);
      rmSync(target, { recursive: true, force: true });
      cpSync(join(upstream, relative(vendorRoot, path)), target, {
        recursive: true,
        filter: (source) =>
          !excluded.some(
            (exclude) => resolve(source) === exclude || resolve(source).startsWith(`${exclude}/`),
          ),
      });
    }
    execFileSync(process.execPath, [formatter(), ...vendoredPaths(manifest)], {
      cwd: root,
      stdio: 'ignore',
    });
    for (const patch of patchFiles(root)) {
      try {
        git(['apply', '--whitespace=nowarn', patch], root);
      } catch (error) {
        throw new Error(
          `${relative(root, patch)} no longer applies to upstream ${revision}. Rewrite the patch against the new text, then run the refresh again. ${unfinished}`,
          { cause: error },
        );
      }
    }
    const hits = findForbiddenText(root);
    if (hits.length > 0) {
      throw new Error(
        `Upstream ${revision} brings back text that clashes with Stendar's delivery rules: ${hits.map(({ file, phrase }) => `"${phrase}" in ${file}`).join(', ')}. Extend the patch in ${patchDirectory} that tailors that file, then run the refresh again. ${unfinished}`,
      );
    }
    const names = findForbiddenNames(root);
    if (names.length > 0) {
      throw new Error(
        `Upstream ${revision} names another agent tool or its review bot: ${names.map(({ file, name }) => `"${name}" in ${file}`).join(', ')}. Extend the wording patch in ${patchDirectory} so that file describes the step for any agent tool, then run the refresh again. ${unfinished}`,
      );
    }
    const commit = git(['rev-parse', 'HEAD'], checkout);
    const version = versionOf(JSON.parse(readFileSync(join(upstream, 'plugin.json'), 'utf8')));
    writeFileSync(
      join(root, manifestFile),
      `${JSON.stringify({ ...manifest, commit, version }, null, 2)}\n`,
    );
    execFileSync(process.execPath, [formatter(), manifestFile], { cwd: root, stdio: 'ignore' });
    return { commit, version, patches: patchFiles(root).map((file) => relative(root, file)) };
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
  const { commit } = refreshPstack(root, { repository, ref: readManifest(root).commit });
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
