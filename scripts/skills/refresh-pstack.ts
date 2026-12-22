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
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { withoutRepositoryEnvironment } from '../security/git-environment.ts';

const manifestFile = '.agents/pstack.json';
const vendorRoot = '.agents';
const patchDirectory = '.agents/patches';
const formatterConfig = '.oxfmtrc.json';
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
    maxBuffer: 64 * 1024 * 1024,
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

const rewrittenPaths = (manifest: PstackManifest): string[] => [
  ...vendoredPaths(manifest),
  manifestFile,
];

export const refreshInputs = (manifest: PstackManifest): string[] => [
  ...rewrittenPaths(manifest),
  patchDirectory,
  formatterConfig,
  'pnpm-workspace.yaml',
  'scripts/security/git-environment.ts',
  'scripts/skills/refresh-pstack.ts',
];

const isUnder = (file: string, paths: readonly string[]): boolean =>
  paths.some((path) => file === path || file.startsWith(`${path}/`));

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

function removeFolder(folder: string): void {
  try {
    rmSync(folder, { recursive: true, force: true });
  } catch {
    process.stderr.write(
      `Could not remove the temporary folder ${folder}. It is safe to delete.\n`,
    );
  }
}

class UnfinishedRefresh extends Error {}

function withTemporaryFolder<Result>(
  name: string,
  work: (folder: string) => Result,
  keepsFolder: (error: unknown) => boolean = () => false,
): Result {
  const folder = mkdtempSync(join(tmpdir(), name));
  let result: Result;
  try {
    result = work(folder);
  } catch (error) {
    if (!keepsFolder(error)) removeFolder(folder);
    throw error;
  }
  removeFolder(folder);
  return result;
}

function readUpstream(repository: string, args: readonly string[], cwd?: string): void {
  try {
    git(args, cwd);
  } catch (error) {
    throw new Error(
      `Could not read the pstack upstream at ${repository}, so nothing was compared or changed. Try again once it can be reached.`,
      { cause: error },
    );
  }
}

function withUpstream<Result>(repository: string, work: (checkout: string) => Result): Result {
  return withTemporaryFolder('pstack-upstream-', (checkout) => {
    readUpstream(repository, [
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
  });
}

const entries = (output: string): string[] => output.split('\0').filter(Boolean);

function refuseLinks(
  repository: string,
  revision: string,
  paths: readonly string[],
  excluded: readonly string[] = [],
): void {
  const linked = entries(git(['ls-tree', '-r', '-z', revision, '--', ...paths], repository))
    .filter((entry) => !/^100(?:644|755) /u.test(entry))
    .map((entry) => entry.slice(entry.indexOf('\t') + 1))
    .filter((path) => !isUnder(path, excluded));
  if (linked.length > 0) {
    throw new Error(
      `The refresh reads only regular files, and ${revision} has a link or a submodule at ${linked.join(', ')}.`,
    );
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

interface Vendored {
  readonly commit: string;
  readonly version: string;
  readonly patches: string[];
}

function format(root: string, paths: readonly string[]): void {
  execFileSync(process.execPath, [formatter(), '--config', formatterConfig, ...paths], {
    cwd: root,
    stdio: 'ignore',
  });
}

function uncommitted(root: string, paths: readonly string[]): string[] {
  return entries(
    git(
      [
        '--literal-pathspecs',
        'status',
        '--porcelain',
        '-z',
        '--no-renames',
        '--untracked-files=all',
        '--ignored=traditional',
        '--',
        ...paths,
      ],
      root,
    ),
  ).map((entry) => entry.slice(3));
}

function withCommittedInputs<Result>(
  root: string,
  commit: string,
  work: (staged: string) => Result,
): Result {
  return withTemporaryFolder(
    'pstack-refresh-',
    (staged) => {
      git([
        'clone',
        '--quiet',
        '--shared',
        '--no-checkout',
        '--config',
        'core.symlinks=false',
        '--config',
        'core.hooksPath=/dev/null',
        root,
        staged,
      ]);
      refuseLinks(staged, commit, [vendorRoot, formatterConfig]);
      git(
        ['sparse-checkout', 'set', '--no-cone', `/${vendorRoot}/`, `/${formatterConfig}`],
        staged,
      );
      git(['checkout', '--quiet', '--detach', commit], staged);
      return work(staged);
    },
    (error) => error instanceof UnfinishedRefresh,
  );
}

function vendorInto(
  root: string,
  manifest: PstackManifest,
  checkout: string,
  revision: string,
): Vendored {
  const upstream = join(checkout, manifest.subdirectory);
  const excluded = manifest.exclude.map((path) => resolve(upstream, path));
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
  format(root, vendoredPaths(manifest));
  for (const patch of patchFiles(root)) {
    try {
      git(['apply', '--whitespace=nowarn', patch], root);
    } catch (error) {
      throw new Error(
        `${relative(root, patch)} no longer applies to upstream ${revision}. Rewrite the patch against the new text, commit that, then run the refresh again.`,
        { cause: error },
      );
    }
  }
  const unmanaged = uncommitted(root, [vendorRoot]).filter(
    (file) => !isUnder(file, vendoredPaths(manifest)),
  );
  if (unmanaged.length > 0) {
    throw new Error(
      `A patch in ${patchDirectory} changes files that the refresh does not manage: ${unmanaged.join(', ')}.`,
    );
  }
  const hits = findForbiddenText(root);
  if (hits.length > 0) {
    throw new Error(
      `Upstream ${revision} brings back text that clashes with Stendar's delivery rules: ${hits.map(({ file, phrase }) => `"${phrase}" in ${file}`).join(', ')}. Extend the patch in ${patchDirectory} that tailors that file, commit that, then run the refresh again.`,
    );
  }
  const names = findForbiddenNames(root);
  if (names.length > 0) {
    throw new Error(
      `Upstream ${revision} names another agent tool or its review bot: ${names.map(({ file, name }) => `"${name}" in ${file}`).join(', ')}. Extend the wording patch in ${patchDirectory} so that file describes the step for any agent tool, commit that, then run the refresh again.`,
    );
  }
  const commit = git(['rev-parse', 'HEAD'], checkout);
  const version = versionOf(JSON.parse(readFileSync(join(upstream, 'plugin.json'), 'utf8')));
  writeFileSync(
    join(root, manifestFile),
    `${JSON.stringify({ ...manifest, commit, version }, null, 2)}\n`,
  );
  format(root, [manifestFile]);
  return { commit, version, patches: patchFiles(root).map((file) => relative(root, file)) };
}

function buildIn(root: string, { repository, ref }: UpstreamOptions = {}): Vendored {
  const manifest = readManifest(root);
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
    const upstreamPath = (path: string): string => `${manifest.subdirectory}/${path}`;
    refuseLinks(
      checkout,
      revision,
      [...vendoredPaths(manifest).map((path) => relative(vendorRoot, path)), 'plugin.json'].map(
        upstreamPath,
      ),
      manifest.exclude.map(upstreamPath),
    );
    readUpstream(source, ['checkout', '--quiet', '--detach', revision], checkout);
    const missing = vendoredPaths(manifest)
      .map((path) => relative(vendorRoot, path))
      .filter((path) => !existsSync(join(checkout, upstreamPath(path))));
    if (missing.length > 0) {
      throw new Error(
        `${manifestFile} lists paths that upstream no longer has: ${missing.join(', ')}. Remove them from the manifest or pick another ref.`,
      );
    }
    try {
      return vendorInto(root, manifest, checkout, revision);
    } catch (error) {
      throw new UnfinishedRefresh(
        `${error instanceof Error ? error.message : String(error)} The files as far as the refresh got are in ${root}. Delete that folder when you no longer need it.`,
        { cause: error },
      );
    }
  });
}

function stageRebuilt(staged: string, manifest: PstackManifest): void {
  git(
    ['--literal-pathspecs', 'add', '--all', '--force', '--', ...rewrittenPaths(manifest)],
    staged,
  );
}

function committerOf(root: string): string[] {
  return ['user.name', 'user.email'].flatMap((key) => {
    const value = git(['config', '--default', '', '--get', key], root);
    return value === '' ? [] : ['-c', `${key}=${value}`];
  });
}

function addBranch(root: string, staged: string, branch: string, commit: string): void {
  git(['update-ref', 'refs/heads/refreshed', commit], staged);
  git(
    [
      '-c',
      'gc.auto=0',
      '-c',
      'maintenance.auto=false',
      'fetch',
      '--quiet',
      '--no-tags',
      '--no-write-fetch-head',
      staged,
      'refs/heads/refreshed',
    ],
    root,
  );
  try {
    git(['update-ref', `refs/heads/${branch}`, commit, '0'.repeat(commit.length)], root);
  } catch (error) {
    throw new Error(
      `The branch ${branch} could not be added. If it is left from an earlier refresh, merge or delete it, then run the refresh again.`,
      { cause: error },
    );
  }
}

function noteUncommitted(root: string, manifest: PstackManifest): void {
  try {
    const left = uncommitted(root, [...rewrittenPaths(manifest), patchDirectory, formatterConfig]);
    if (left.length > 0) {
      process.stderr.write(
        `The refresh uses your last commit, so it leaves out these uncommitted changes: ${left.join(', ')}\n`,
      );
    }
  } catch {
    process.stderr.write(
      'The refresh uses your last commit. Uncommitted changes could not be listed.\n',
    );
  }
}

export function refreshPstack(
  root: string,
  options: UpstreamOptions = {},
): Vendored & { readonly branch: string | undefined } {
  const base = git(['rev-parse', 'HEAD'], root);
  return withCommittedInputs(root, base, (staged) => {
    noteUncommitted(root, readManifest(staged));
    const vendored = buildIn(staged, options);
    stageRebuilt(staged, readManifest(staged));
    const tree = git(['write-tree'], staged);
    if (tree === git(['rev-parse', `${base}^{tree}`], staged)) {
      return { ...vendored, branch: undefined };
    }
    const branch = `refresh-pstack-${vendored.commit.slice(0, 12)}`;
    const message = `chore(skills): refresh pstack to ${vendored.version}`;
    addBranch(
      root,
      staged,
      branch,
      git([...committerOf(root), 'commit-tree', tree, '-p', base, '-m', message], staged),
    );
    return { ...vendored, branch };
  });
}

export function differenceFromUpstream(
  root: string,
  { repository }: UpstreamOptions = {},
): { readonly commit: string; readonly difference: string } {
  const head = git(['rev-parse', 'HEAD'], root);
  return withCommittedInputs(root, head, (staged) => {
    const { commit } = readManifest(staged);
    buildIn(staged, { repository, ref: commit });
    stageRebuilt(staged, readManifest(staged));
    return { commit, difference: git(['diff', '--cached', '--no-ext-diff', head], staged) };
  });
}

export function inputsChangedSince(root: string, base: string): boolean {
  const inputs = refreshInputs(readManifest(root));
  return (
    git(['--literal-pathspecs', 'diff', '--name-only', base, 'HEAD', '--', ...inputs], root) !== ''
  );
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
        `pstack upstream moved: ${manifestFile} records ${result.version} at ${result.recorded}, and upstream is now at ${result.head}. Run pnpm skills:refresh-pstack, review the branch it adds, and open a pull request.\n`,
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
      const { commit, difference } = differenceFromUpstream(root, { repository });
      if (difference) {
        process.stderr.write(
          `${difference}\nThe vendored pstack differs from upstream ${commit} with the Stendar patches applied. Record an edit in ${patchDirectory}, or run pnpm skills:refresh-pstack --ref ${commit}.\n`,
        );
        process.exitCode = 1;
      } else {
        process.stdout.write(
          `The vendored pstack equals upstream ${commit} with the Stendar patches applied.\n`,
        );
      }
    }
  } else {
    const { commit, version, patches, branch } = refreshPstack(root, { repository, ref });
    process.stdout.write(
      branch === undefined
        ? `Your last commit already holds pstack ${version} at ${commit} with the ${patches.length} Stendar patches.\n`
        : `Added the branch ${branch} with pstack ${version} at ${commit} and ${patches.length} Stendar patches. Review it, then run git merge ${branch}\n`,
    );
  }
}
