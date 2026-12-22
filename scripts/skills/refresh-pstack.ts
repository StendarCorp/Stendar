import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { withoutRepositoryEnvironment } from '../security/git-environment.ts';

const manifestFile = '.agents/pstack.json';
const vendorRoot = '.agents';
const patchDirectory = '.agents/patches';
const refreshScript = 'scripts/skills/refresh-pstack.ts';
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
  }).trimEnd();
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

function fromUpstream(repository: string, args: readonly string[], cwd?: string): void {
  try {
    git([...args, '--quiet'], cwd);
  } catch (error) {
    throw new Error(
      `Could not read the pstack upstream at ${repository}, so nothing was compared or changed. Try again once it can be reached.`,
      { cause: error },
    );
  }
}

function withUpstream<Result>(repository: string, work: (checkout: string) => Result): Result {
  const checkout = mkdtempSync(join(tmpdir(), 'pstack-upstream-'));
  try {
    fromUpstream(repository, [
      'clone',
      '--filter=blob:none',
      '--no-checkout',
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

function patchFiles(root: string): string[] {
  const directory = join(root, patchDirectory);
  if (!existsSync(directory)) return [];
  return readdirSync(directory)
    .filter((file) => file.endsWith('.patch'))
    .sort()
    .map((file) => join(directory, file));
}

const rewrittenPaths = (manifest: PstackManifest): string[] => [
  ...vendoredPaths(manifest),
  manifestFile,
];

function uncommitted(root: string, paths: readonly string[]): string[] {
  return git(
    ['status', '--porcelain', '--no-renames', '--untracked-files=all', '--ignored', '--', ...paths],
    root,
  )
    .split('\n')
    .filter(Boolean)
    .map((line) => line.slice(3));
}

function firstLink(root: string, paths: readonly string[]): string | undefined {
  return paths
    .flatMap((path) =>
      path.split('/').map((_, index, parts) => parts.slice(0, index + 1).join('/')),
    )
    .find((path) => lstatSync(join(root, path), { throwIfNoEntry: false })?.isSymbolicLink());
}

function undoCommands(root: string, manifest: PstackManifest): string {
  const changed = uncommitted(root, rewrittenPaths(manifest));
  const touched = rewrittenPaths(manifest).filter((path) =>
    changed.some((file) => file === path || file.startsWith(`${path}/`)),
  );
  const committed = git(['ls-tree', '--name-only', 'HEAD', '--', ...touched], root)
    .split('\n')
    .filter(Boolean);
  return [
    ...(committed.length > 0
      ? [`git restore --source=HEAD --staged --worktree -- ${committed.join(' ')}`]
      : []),
    `git clean -fdx -- ${touched.join(' ')}`,
  ].join('\n');
}

function vendor(
  root: string,
  manifest: PstackManifest,
  checkout: string,
  revision: string,
): RefreshResult {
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
        `${relative(root, patch)} no longer applies to upstream ${revision}. Rewrite the patch against the new text, then run the refresh again.`,
        { cause: error },
      );
    }
  }
  const hits = findForbiddenText(root);
  if (hits.length > 0) {
    throw new Error(
      `Upstream ${revision} brings back text that clashes with Stendar's delivery rules: ${hits.map(({ file, phrase }) => `"${phrase}" in ${file}`).join(', ')}. Extend the patch in ${patchDirectory} that tailors that file, then run the refresh again.`,
    );
  }
  const names = findForbiddenNames(root);
  if (names.length > 0) {
    throw new Error(
      `Upstream ${revision} names another agent tool or its review bot: ${names.map(({ file, name }) => `"${name}" in ${file}`).join(', ')}. Extend the wording patch in ${patchDirectory} so that file describes the step for any agent tool, then run the refresh again.`,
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
}

interface RefreshResult {
  readonly commit: string;
  readonly version: string;
  readonly patches: string[];
}

export function refreshPstack(
  root: string,
  { repository, ref }: UpstreamOptions = {},
): RefreshResult {
  const manifest = readManifest(root);
  const link = firstLink(root, rewrittenPaths(manifest));
  if (link !== undefined) {
    throw new Error(
      `${link} is a link, so the refresh could change files that it does not manage. Put a regular file or folder there and commit it first.`,
    );
  }
  const unsaved = uncommitted(root, [...rewrittenPaths(manifest), patchDirectory]);
  if (unsaved.length > 0) {
    throw new Error(
      `The refresh starts only from committed files, so that Git can undo it. Commit, stash or remove these changes first: ${unsaved.join(', ')}`,
    );
  }
  const source = repository ?? manifest.repository;
  return withUpstream(source, (checkout) => {
    const revision = ref ?? `origin/${manifest.ref}`;
    try {
      git(['merge-base', '--is-ancestor', revision, `origin/${manifest.ref}`], checkout);
    } catch (error) {
      throw new Error(`${revision} is not on the ${manifest.ref} branch of ${source}.`, {
        cause: error,
      });
    }
    fromUpstream(source, ['checkout', '--detach', revision], checkout);
    try {
      return vendor(root, manifest, checkout, revision);
    } catch (error) {
      if (uncommitted(root, rewrittenPaths(manifest)).length === 0) throw error;
      throw new Error(
        `${error instanceof Error ? error.message : String(error)}\nThe refresh stopped partway. To get back to where you started, run:\n${undoCommands(root, manifest)}`,
        { cause: error },
      );
    }
  });
}

export function pstackChangedSince(root: string, base: string): boolean {
  const inputs = [...rewrittenPaths(readManifest(root)), patchDirectory, refreshScript];
  return git(['diff', '--name-only', base, 'HEAD', '--', ...inputs], root) !== '';
}

export function rebuildPstack(
  root: string,
  { repository }: UpstreamOptions = {},
): { readonly commit: string; readonly changed: string[]; readonly undo: string } {
  const manifest = readManifest(root);
  refreshPstack(root, { repository, ref: manifest.commit });
  return {
    commit: manifest.commit,
    changed: uncommitted(root, rewrittenPaths(manifest)),
    undo: undoCommands(root, manifest),
  };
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
    if (since && !pstackChangedSince(root, since)) {
      process.stdout.write(`Nothing that decides the vendored pstack changed since ${since}.\n`);
    } else {
      const { commit, changed, undo } = rebuildPstack(root, { repository });
      if (changed.length > 0) {
        execFileSync('git', ['--no-pager', 'diff', 'HEAD', '--', vendorRoot], {
          cwd: root,
          env: withoutRepositoryEnvironment(process.env),
          stdio: 'inherit',
        });
        process.stderr.write(
          `The vendored pstack differs from upstream ${commit} with the Stendar patches applied: ${changed.join(', ')}. The rebuilt files are now in the checkout. Commit them, or record the edit in ${patchDirectory} and undo the rebuild with:\n${undo}\n`,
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
