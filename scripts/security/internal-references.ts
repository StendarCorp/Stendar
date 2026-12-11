#!/usr/bin/env node

import { execFileSync, spawnSync } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import ts from 'typescript';

import { parseScript } from '../ci/typescript-source.ts';
import { classifyAuthoredFilePath } from './authored-file-classification.ts';
import { gitOutputLines, withoutRepositoryEnvironment } from './git-environment.ts';
import {
  entryAt,
  gitLineNumbers,
  linkedPath,
  markdownLinks,
  markdownProse,
  markdownSectionIds,
  sourceLines,
} from './markdown.ts';
import { notRegularFile, unreadableTrackedFile } from './read-failures.ts';

interface Link {
  readonly line: number;
  readonly endLine: number;
  readonly target: string;
}

interface BlameOwner {
  readonly commit: string;
  readonly line: number;
}

interface GitResult {
  readonly ok: boolean;
  readonly stdout: string;
  readonly reason: string;
}

interface Patch {
  readonly file: string;
  readonly source: string;
}

const later = (left: number | undefined, right: number | undefined): boolean =>
  left !== undefined && right !== undefined && left > right;

const privateRepositoryLinkGuidance =
  'links to an issue, pull request, or discussion in a private organization repository, which public readers cannot open';
const bareIssueReferenceGuidance =
  'cites an issue number from the private working repository, which GitHub would link to an unrelated public issue';
const deadLinkGuidance =
  'links to a path that is not in the repository; link to a tracked file or drop the link';

const repositoryLinkPattern =
  /github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)\/(?:issues|pull|discussions)\b/gu;
const publicOwner = 'stendarcorp';
const publicRepository = 'stendar';
const bareIssueReferencePattern = /(?<![\w&/#$!{\\])#\d{2,5}(?![\w;-])/gu;

const markdownFile = /\.(?:md|mdc|mdx|markdown)$/iu;
const siteRoot = 'docs/';
const vendoredPatchRoot = '.agents/patches';

export function trackedPaths(files: readonly string[]): Set<string> {
  const paths = new Set(files);
  for (const file of files) {
    for (
      let directory = posix.dirname(file);
      directory !== '.';
      directory = posix.dirname(directory)
    )
      paths.add(directory);
  }
  return paths;
}

const authoredMarkdown = (file: string): boolean =>
  markdownFile.test(file) &&
  !['generated', 'vendored'].includes(classifyAuthoredFilePath(file).category);

function runGit(workspace: string, args: readonly string[], input?: string): GitResult {
  const result = spawnSync('git', args, {
    cwd: workspace,
    env: {
      ...withoutRepositoryEnvironment(process.env),
      GIT_DIR: join(workspace, '.git'),
      GIT_WORK_TREE: workspace,
      GIT_CEILING_DIRECTORIES: dirname(workspace),
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'check',
      GIT_AUTHOR_EMAIL: 'check@example.invalid',
      GIT_COMMITTER_NAME: 'check',
      GIT_COMMITTER_EMAIL: 'check@example.invalid',
    },
    input,
    encoding: 'utf8',
    maxBuffer: 1 << 28,
  });
  if (result.error) throw result.error;
  return {
    ok: result.status === 0,
    stdout: result.stdout,
    reason:
      gitOutputLines(result.stderr).find((line) => line.trim()) ?? `git ${String(args[0])} failed`,
  };
}

function scratchGit(workspace: string, args: readonly string[], input?: string): string {
  const result = runGit(workspace, args, input);
  if (!result.ok) throw new Error(`git ${args.join(' ')}: ${result.reason}`);
  return result.stdout;
}

function snapshot(workspace: string): string {
  scratchGit(workspace, ['add', '--all', '--force']);
  return scratchGit(workspace, ['write-tree']).trim();
}

function blamedLines(workspace: string, commit: string, path: string): Map<number, BlameOwner> {
  const owners = new Map<number, BlameOwner>();
  for (const line of gitOutputLines(
    scratchGit(workspace, ['blame', '--porcelain', commit, '--', path]),
  )) {
    const header = /^([0-9a-f]{40,64}) (\d+) (\d+)(?: \d+)?$/u.exec(line);
    if (header) owners.set(Number(header[3]), { commit: header[1] ?? '', line: Number(header[2]) });
  }
  return owners;
}

function renameSources(workspace: string, before: string, after: string): Map<string, string> {
  const fields = scratchGit(workspace, ['diff', '--name-status', '-z', '-M', before, after]).split(
    '\0',
  );
  const sources = new Map<string, string>();
  for (let at = 0; at < fields.length - 1; ) {
    const status = fields[at] ?? '';
    if (/^[RC]/u.test(status)) {
      if (status.startsWith('R')) sources.set(fields[at + 2] ?? '', fields[at + 1] ?? '');
      at += 3;
    } else at += 2;
  }
  return sources;
}

function gitLinks(source: string): Link[] {
  const gitLine = gitLineNumbers(source);
  return markdownLinks(source).map((link) => ({
    ...link,
    line: entryAt(gitLine, link.line - 1),
    endLine: entryAt(gitLine, link.endLine - 1),
  }));
}

function memoize<Args extends readonly (number | string)[], Result>(
  compute: (...args: Args) => Result,
): (...args: Args) => Result {
  const cache = new Map<string, { readonly value: Result }>();
  return (...args) => {
    const key = JSON.stringify(args);
    const cached = cache.get(key);
    if (cached !== undefined) return cached.value;
    const value = compute(...args);
    cache.set(key, { value });
    return value;
  };
}

const isDead = (file: string, target: string, tracked: ReadonlySet<string>): boolean => {
  if (target.startsWith('/') && !target.startsWith('//') && file.startsWith(siteRoot)) return false;
  const path = linkedPath(file, target);
  return path !== undefined && path !== '.' && path !== '' && !tracked.has(path);
};

export function findPatchDeadLinks({
  patches,
  files,
  readSource,
}: {
  readonly patches: readonly Patch[];
  readonly files: readonly string[];
  readonly readSource: (file: string) => string | undefined;
}): string[] {
  if (patches.length === 0) return [];
  const workspace = mkdtempSync(join(tmpdir(), 'stendar-patch-links-'));
  try {
    scratchGit(workspace, ['init', '--quiet']);
    const outside: string[] = [];
    for (const path of files) {
      const text = path.startsWith('.agents/') ? readSource(path) : undefined;
      if (text === undefined) {
        outside.push(path);
        continue;
      }
      mkdirSync(dirname(join(workspace, path)), { recursive: true });
      writeFileSync(join(workspace, path), text);
    }
    const ordered = [...patches].sort((left, right) => (left.file < right.file ? -1 : 1));
    const trees = [snapshot(workspace)];
    for (const { file, source } of [...ordered].reverse()) {
      const undone = runGit(workspace, ['apply', '--whitespace=nowarn', '--reverse'], source);
      if (!undone.ok)
        return [
          `${file}: does not apply in reverse to the tracked files under .agents/ (${undone.reason}); rewrite the patch against them.`,
        ];
      trees.unshift(snapshot(workspace));
    }
    const commits = [
      scratchGit(workspace, ['commit-tree', entryAt(trees, 0), '-m', 'upstream']).trim(),
    ];
    for (const [index, { file }] of ordered.entries())
      commits.push(
        scratchGit(workspace, [
          'commit-tree',
          entryAt(trees, index + 1),
          '-p',
          entryAt(commits, index),
          '-m',
          file,
        ]).trim(),
      );
    const indexOf = new Map(commits.map((commit, index) => [commit, index]));
    const listings = trees.map(
      (tree) =>
        new Set(
          scratchGit(workspace, ['ls-tree', '-r', '-z', '--name-only', tree])
            .split('\0')
            .filter(Boolean),
        ),
    );
    const trackedAt = listings.map((listing) => trackedPaths([...outside, ...listing]));
    const sourceAt = memoize((index: number, path: string): string | undefined =>
      entryAt(listings, index).has(path)
        ? scratchGit(workspace, ['cat-file', 'blob', `${entryAt(trees, index)}:${path}`])
        : undefined,
    );
    const blameAt = memoize(
      (index: number, path: string): Map<number, BlameOwner> =>
        blamedLines(workspace, entryAt(commits, index), path),
    );
    const renamesAt = memoize(
      (index: number): Map<string, string> =>
        renameSources(workspace, entryAt(trees, index - 1), entryAt(trees, index)),
    );
    const pathBefore = (index: number, path: string): string | undefined =>
      renamesAt(index).get(path) ?? (entryAt(listings, index - 1).has(path) ? path : undefined);
    const last = trees.length - 1;
    const commitIndex = (commit: string | undefined): number | undefined =>
      commit === undefined ? undefined : indexOf.get(commit);
    const linkFinding = (path: string, { line, endLine, target }: Link): string[] => {
      const owners = blameAt(last, path);
      let anchor = line;
      for (let at = line; at <= endLine; at += 1)
        if (later(commitIndex(owners.get(at)?.commit), commitIndex(owners.get(anchor)?.commit)))
          anchor = at;
      const origin = owners.get(anchor);
      if (origin === undefined)
        throw new TypeError(`git blame gave no owner for ${path}:${String(anchor)}`);
      const born = indexOf.get(origin.commit);
      if (born === undefined)
        throw new TypeError(`git blame named a commit outside the patch chain for ${path}`);
      const paths = new Map<number, string | undefined>([[last, path]]);
      for (let index = last; index > born && paths.get(index) !== undefined; index -= 1) {
        const current = paths.get(index);
        paths.set(index - 1, current === undefined ? undefined : pathBefore(index, current));
      }
      const lineAt = (index: number): number | undefined => {
        if (index === last) return anchor;
        if (index === born) return origin.line;
        const file = paths.get(index);
        if (file === undefined) return undefined;
        for (const [at, owner] of blameAt(index, file))
          if (owner.commit === origin.commit && owner.line === origin.line) return at;
        return undefined;
      };
      const deadAt = (index: number): boolean => {
        const file = paths.get(index);
        if (file === undefined || !isDead(file, target, entryAt(trackedAt, index))) return false;
        const source = sourceAt(index, file);
        const at = lineAt(index);
        return (
          source !== undefined &&
          at !== undefined &&
          gitLinks(source).some(
            (link) => link.target === target && link.line <= at && at <= link.endLine,
          )
        );
      };
      if (born === 0 && deadAt(0)) return [];
      let since = last;
      while (since > Math.max(born, 1) && deadAt(since - 1)) since -= 1;
      const cause = since === born ? 'added by' : 'broken by';
      return [
        `${path}:${String(anchor)}, ${cause} ${entryAt(ordered, since - 1).file}: "${target}" ${deadLinkGuidance}.`,
      ];
    };
    return [...entryAt(listings, last)]
      .filter((path) => markdownFile.test(path))
      .flatMap((path) =>
        gitLinks(sourceAt(last, path) ?? '')
          .filter(({ target }) => isDead(path, target, entryAt(trackedAt, last)))
          .flatMap((link) => linkFinding(path, link)),
      );
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
}

export function findDeadLinks({
  file,
  source,
  tracked,
}: {
  readonly file: string;
  readonly source: string;
  readonly tracked: ReadonlySet<string>;
}): string[] {
  if (!authoredMarkdown(file)) return [];
  return markdownLinks(source)
    .filter(({ target }) => isDead(file, target, tracked))
    .map(({ line, target }) => `${file}:${String(line)}: "${target}" ${deadLinkGuidance}.`);
}

export function findInternalReferences({
  file,
  source,
}: {
  readonly file: string;
  readonly source: string;
}): string[] {
  const findings: string[] = [];
  const lines = sourceLines(source);
  for (const [index, line] of lines.entries()) {
    const at = `${file}:${String(index + 1)}`;
    for (const [match, owner, repository] of line.matchAll(repositoryLinkPattern))
      if (owner?.toLowerCase() === publicOwner && repository?.toLowerCase() !== publicRepository)
        findings.push(`${at}: "${match}" ${privateRepositoryLinkGuidance}.`);
    for (const [match] of line.matchAll(bareIssueReferencePattern))
      findings.push(`${at}: "${match}" ${bareIssueReferenceGuidance}.`);
  }
  return findings;
}

const policyDocument = /^(?:(?:AGENTS|CONTRIBUTING|SECURITY)\.md$|(?:\.agents|\.claude|docs)\/)/u;
const policyName = /`?(?:AGENTS|CONTRIBUTING|SECURITY)\.md`?/u.source;
const quotedName = /(?:"[^"]+"|“[^”]+”|'[^']+'|‘[^’]+’)/u.source;
const quotedPolicySection = new RegExp(
  String.raw`${policyName}\s+(?:(?:under|section)\s+)?${quotedName}|(?<!\w)${quotedName}(?:\s+(?:section|terms))?\s+(?:in|of)\s+(?:root\s+)?${policyName}`,
  'iu',
);
const literalSection =
  /(?<![^\s("'`<])(?:[.\p{L}\p{N}_/%-]+)\.md#[^\s\x00"'()`<>[\]{}]+(?=$|[\s"'()`<>[\]{}])/giu;

function scriptPolicyLiterals(file: string, source: string): { text: string; line: number }[] {
  const literals: { text: string; line: number }[] = [];
  if (!/\.md\b/iu.test(source)) return literals;
  const parsed = parseScript(file, source);
  if (!parsed) return literals;
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node)) {
      const followsExpression =
        node.kind === ts.SyntaxKind.TemplateMiddle || node.kind === ts.SyntaxKind.TemplateTail;
      const precedesExpression =
        node.kind === ts.SyntaxKind.TemplateMiddle || node.kind === ts.SyntaxKind.TemplateHead;
      const text = (followsExpression ? '\0' : '') + node.text + (precedesExpression ? '\0' : '');
      const start = parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line;
      const end = parsed.getLineAndCharacterOfPosition(node.end).line;
      for (const [offset, part] of sourceLines(text).entries()) {
        if (/\.md\b/iu.test(part))
          literals.push({ text: part, line: Math.min(start + offset, end) + 1 });
      }
    } else ts.forEachChild(node, visit);
  };
  visit(parsed);
  return literals;
}

function policySectionIssues(sources: ReadonlyMap<string, string | undefined>): string[] {
  const failures: string[] = [];
  const sectionsAt = memoize((file: string) => markdownSectionIds(sources.get(file) ?? ''));
  function checkSection(file: string, line: number, target: string, relativeTo: string) {
    const fragment = target.split('#')[1];
    const destination = target.startsWith('#') ? file : linkedPath(relativeTo, target);
    if (
      fragment &&
      destination &&
      markdownFile.test(destination) &&
      !sectionsAt(destination).has(fragment)
    )
      failures.push(`${file}:${String(line)}: missing Markdown section in ${target}`);
  }
  for (const [file, source] of sources) {
    if (!source) continue;
    if (
      /\.[cm]?[jt]sx?$/u.test(file) &&
      !/(?:\.(?:test|spec)\.|(?:^|\/)(?:__)?(?:tests?|fixtures)(?:__)?\/)/u.test(file)
    ) {
      for (const { text, line } of scriptPolicyLiterals(file, source)) {
        for (const match of text.matchAll(literalSection)) {
          const target = match[0].replace(/[.,;:!?]+$/u, '');
          checkSection(file, line, target, /^\.\.?\//u.test(target) ? file : '.');
        }
        if (quotedPolicySection.test(text))
          failures.push(
            `${file}:${String(line)}: use a Markdown link for the quoted policy section`,
          );
      }
      continue;
    }
    if (!markdownFile.test(file) || !policyDocument.test(file)) continue;
    for (const { target, line } of markdownLinks(source)) checkSection(file, line, target, file);
    for (const { kind, segments, line } of markdownProse(source, { skipLinks: true })) {
      if (
        kind === 'paragraph' &&
        quotedPolicySection.test(segments.map(({ value }) => value).join(''))
      )
        failures.push(`${file}:${String(line)}: use a Markdown link for the quoted policy section`);
    }
  }
  return failures;
}

export function checkInternalReferences({
  files,
  readSource,
}: {
  readonly files: readonly string[];
  readonly readSource: (file: string) => string | undefined;
}): string[] {
  const tracked = trackedPaths(files);
  const failures: string[] = [];
  const sources = new Map<string, string | undefined>();
  for (const file of files) {
    try {
      sources.set(file, readSource(file));
    } catch (cause) {
      failures.push(unreadableTrackedFile(file, cause));
    }
  }
  failures.push(...policySectionIssues(sources));
  const sourceOf = (file: string): string | undefined => sources.get(file);
  for (const file of files) {
    const source = sourceOf(file);
    if (source === undefined) continue;
    failures.push(...findInternalReferences({ file, source }));
    failures.push(...findDeadLinks({ file, source, tracked }));
  }
  const patches = files
    .filter(
      (file) =>
        sources.has(file) && posix.dirname(file) === vendoredPatchRoot && file.endsWith('.patch'),
    )
    .map((file) => ({ file, source: sourceOf(file) ?? '' }));
  const patchTargetsUnread = files.some(
    (file) => file.startsWith('.agents/') && !sources.has(file),
  );
  if (!patchTargetsUnread) {
    failures.push(...findPatchDeadLinks({ patches, files, readSource: sourceOf }));
  }
  return failures;
}

export function readTrackedText(repoRoot: string, file: string): string | undefined {
  const fullPath = join(repoRoot, file);
  const stats = lstatSync(fullPath);
  if (stats.isSymbolicLink()) return undefined;
  if (!stats.isFile()) throw notRegularFile(fullPath);
  const bytes = readFileSync(fullPath);
  if (bytes.includes(0)) return undefined;
  return bytes.toString('utf8');
}

export function trackedFiles(repoRoot: string): string[] {
  return execFileSync('git', ['ls-files', '-z', '--cached'], { cwd: repoRoot, encoding: 'utf8' })
    .split('\0')
    .filter(Boolean);
}

export function checkRepositoryInternalReferences({
  repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..'),
}: { readonly repoRoot?: string } = {}): string[] {
  return checkInternalReferences({
    files: [...new Set(trackedFiles(repoRoot))],
    readSource: (file) => readTrackedText(repoRoot, file),
  });
}

function main(): void {
  const [root, ...extra] = process.argv.slice(2);
  if (extra.length) throw new Error('Usage: internal-references.ts [repository-root]');
  const failures = checkRepositoryInternalReferences(root ? { repoRoot: resolve(root) } : {});
  if (failures.length) {
    process.stderr.write([...failures, ''].join('\n'));
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();
