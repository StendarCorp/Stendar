#!/usr/bin/env node

import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import { dirname, join, posix, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { classifyAuthoredFilePath } from './authored-file-classification.ts';
import { linkedPath, markdownLinks, sourceLines } from './markdown.ts';
import { notRegularFile, unreadableTrackedFile } from './read-failures.ts';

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

const isDead = (file: string, target: string, tracked: ReadonlySet<string>): boolean => {
  if (target.startsWith('/') && !target.startsWith('//') && file.startsWith(siteRoot)) return false;
  const path = linkedPath(file, target);
  return path !== undefined && path !== '.' && path !== '' && !tracked.has(path);
};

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

export function checkInternalReferences({
  files,
  readSource,
}: {
  readonly files: readonly string[];
  readonly readSource: (file: string) => string | undefined;
}): string[] {
  const tracked = trackedPaths(files);
  const failures: string[] = [];
  for (const file of files) {
    let source: string | undefined;
    try {
      source = readSource(file);
    } catch (cause) {
      failures.push(unreadableTrackedFile(file, cause));
      continue;
    }
    if (source === undefined) continue;
    failures.push(...findInternalReferences({ file, source }));
    failures.push(...findDeadLinks({ file, source, tracked }));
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
