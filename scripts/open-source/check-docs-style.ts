#!/usr/bin/env node

import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';

import { withoutRepositoryEnvironment } from '../security/git-environment.ts';
import {
  entryAt,
  gitLineNumbers,
  type MarkdownSegment,
  markdownLinks,
  markdownProse,
  sourceLines,
} from '../security/markdown.ts';
import { isDirectInvocation, reportViolations } from '../security/yaml-config.ts';

const properNames = [
  'Stendar Corp',
  'Stendar',
  'Coinbase',
  'Telegram Bot API',
  'Telegram',
  'Grok Bot',
  'Cloudflare Access',
  'Cloudflare Pages',
  'Cloudflare Tunnel',
  'Tailscale Serve',
  'Take control',
  'Linux',
  'Windows',
  'Ed25519',
] as const;

const skippedPrefixes = ['.agents/', '.claude/'];
const userDocsPrefix = 'docs/src/content/docs/';
const rootUserDocs = new Set(['README.md', 'CONTRIBUTING.md', 'SECURITY.md']);
const paragraphLimit = 1200;
const word = /[A-Za-z][A-Za-z0-9'.-]*/gu;
const acronym = /^[A-Z](?:[A-Z0-9]+s?)?$/u;
const innerCapital = /^[A-Za-z][a-z0-9]*[A-Z]/u;
const escapedName = (name: string): string => name.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
const properName = new RegExp(`\\b(?:${properNames.map(escapedName).join('|')})\\b`, 'gu');

interface StyleViolation {
  readonly file: string;
  readonly line: number;
  readonly message: string;
}

const proseText = (segments: readonly MarkdownSegment[]): string =>
  segments.map((segment) => (segment.kind === 'code' ? ' code ' : segment.value)).join('');

function capitalizedWords(text: string): string[] {
  const words = text.replace(properName, ' ').match(word) ?? [];
  const firstWord = text.match(word)?.[0];
  const rest = words[0] === firstWord ? words.slice(1) : words;
  return rest.filter(
    (candidate) =>
      /^[A-Z]/u.test(candidate) && !acronym.test(candidate) && !innerCapital.test(candidate),
  );
}

interface DocsSource {
  readonly file: string;
  readonly source: string;
}

interface Heading {
  readonly file: string;
  readonly line: number;
  readonly text: string;
}

function headingViolation({ file, line, text }: Heading): StyleViolation[] {
  const words = capitalizedWords(text);
  if (words.length === 0) return [];
  return [
    {
      file,
      line,
      message: `heading "${text.trim()}" capitalizes ${words.map((name) => `"${name}"`).join(', ')}; use sentence case, as rule 15 in .agents/skills/unslop/SKILL.md#unslop specifies, or add a proper name to properNames in scripts/open-source/check-docs-style.ts`,
    },
  ];
}

const isUserDoc = (file: string): boolean =>
  file.startsWith(userDocsPrefix) || rootUserDocs.has(file);

const isPackageReadme = (file: string): boolean => file.endsWith('/README.md');

interface Paragraph {
  readonly file: string;
  readonly line: number;
  readonly length: number;
}

function paragraphViolation({ file, line, length }: Paragraph): StyleViolation[] {
  if (length <= paragraphLimit) return [];
  return [
    {
      file,
      line,
      message: `paragraph has ${length} characters, more than the ${paragraphLimit} a user documentation paragraph may hold; split it into shorter paragraphs, steps, a list or a table`,
    },
  ];
}

const aiAgent = /\bAI\s+agent/gu;
const quotedBlockStart = /^\s*(?:(?:[-*+]|\d{1,9}[.)])\s+)*>/u;

function aiAgentViolations({
  file,
  line,
  text,
}: {
  readonly file: string;
  readonly line: number;
  readonly text: string;
}): StyleViolation[] {
  return [...text.matchAll(aiAgent)].map((match) => ({
    file,
    line: line + sourceLines(text.slice(0, match.index)).length - 1,
    message:
      'says "AI agent"; call the model an agent and the program it works in an AI client, as the glossary does, and quote program output in a code span or a block quote',
  }));
}

export function checkDocsStyle({ file, source }: DocsSource): StyleViolation[] {
  const lines = sourceLines(source);
  const namesAgents = isUserDoc(file) || isPackageReadme(file);
  return markdownProse(source).flatMap((block) => {
    const text = proseText(block.segments);
    const quoted = block.kind !== 'title' && quotedBlockStart.test(lines[block.line - 1] ?? '');
    const wording =
      namesAgents && !quoted ? aiAgentViolations({ file, line: block.line, text }) : [];
    if (block.kind !== 'paragraph')
      return [...headingViolation({ file, line: block.line, text }), ...wording];
    if (!isUserDoc(file)) return wording;
    const length = block.segments.reduce((total, segment) => total + [...segment.value].length, 0);
    return [...paragraphViolation({ file, line: block.line, length }), ...wording];
  });
}

function trackedFiles(root: string, patterns: readonly string[]): string[] {
  return execFileSync('git', ['ls-files', '-z', '--', ...patterns], {
    cwd: root,
    encoding: 'utf8',
    env: withoutRepositoryEnvironment(process.env),
  })
    .split('\0')
    .filter((file) => file !== '');
}

function trackedProse(root: string): string[] {
  return trackedFiles(root, ['*.md', '*.mdx']).filter(
    (file) => !skippedPrefixes.some((prefix) => file.startsWith(prefix)),
  );
}

const docsPages = 'docs/src/content/docs/';
const docsOverview = `${docsPages}index.md`;

function pageRoute(file: string): string {
  const path = file
    .slice(docsPages.length)
    .replace(/\.mdx?$/u, '')
    .replace(/(?:^|\/)index$/u, '');
  return path === '' ? '/' : `/${path}/`;
}

const overviewOrigin = 'https://overview.invalid';

function decodedPath(url: URL): string {
  try {
    return decodeURI(url.pathname);
  } catch (error) {
    if (error instanceof URIError) return url.pathname;
    throw error;
  }
}

function routeOf(url: URL): string {
  const path = decodedPath(url);
  return path.endsWith('/') ? path : `${path}/`;
}

function linkRoute(target: string): string | undefined {
  const url = URL.parse(target, `${overviewOrigin}/`);
  return url === null || url.origin !== overviewOrigin ? undefined : routeOf(url);
}

interface OverviewLinks {
  readonly pages: readonly string[];
  readonly overviewSource: string;
}

export function unlinkedDocsPages({ pages, overviewSource }: OverviewLinks): StyleViolation[] {
  const linked = new Set(
    markdownLinks(overviewSource)
      .filter(({ kind }) => kind === 'link' || kind === 'definition')
      .map(({ target }) => linkRoute(target))
      .filter((route) => route !== undefined),
  );
  return pages
    .filter((page) => page.startsWith(docsPages) && page !== docsOverview)
    .filter((page) => !linked.has(pageRoute(page)))
    .map((page) => ({
      file: docsOverview,
      line: 1,
      message: `the docs overview links no page at ${pageRoute(page)}, which ${page} serves; add a line that links it to ${docsOverview}, so every guide is reachable from the overview`,
    }));
}

const siteConfig = 'docs/astro.config.ts';
const pagesConfig = 'docs/wrangler.toml';
const configuredSite = /^\s*site:\s*(?<quote>['"])(?<site>[^'"]+)\k<quote>,?\s*$/mu;
const pagesProject = /^name\s*=\s*"(?<name>[^"]+)"\s*$/mu;
const linkedAddress = /https?:\/\/[^\s"'`<>()[\]{}\\|^]+/giu;
const trailingPunctuation = new Set(['.', ',', ';', ':', '!', '?', '*', '_', '~']);
const exampleHosts = /(?:^|\.)(?:example\.(?:com|net|org)|example|invalid|test|localhost)$/u;
const sourceRepository = 'stendarcorp/stendar';
const docsSourceOnGitHub =
  /^\/(?<repository>[^/]+\/[^/]+)\/(?:blob|tree)\/(?:[^/]+\/)+?(?<file>docs\/src\/content\/docs(?:\/[^?#]*)?)$/u;
const ownedBy = `the address that the \`site\` setting in ${siteConfig} owns`;

interface DocsAddress {
  readonly site: URL;
  readonly pagesHost: string;
  readonly siteFamily: string;
}

export function docsAddress({
  siteSource,
  pagesSource,
}: {
  readonly siteSource: string;
  readonly pagesSource: string;
}): DocsAddress {
  const site = configuredSite.exec(siteSource)?.groups?.['site'];
  const name = pagesProject.exec(pagesSource)?.groups?.['name'];
  const url = site === undefined ? null : URL.parse(site);
  if (url === null) {
    throw new Error(
      `${siteConfig} sets no site address, so no docs link could be checked against it; set site to the docs site's https address`,
    );
  }
  if (name === undefined) {
    throw new Error(
      `${pagesConfig} names no Cloudflare Pages project, so links to its pages.dev address could not be found; restore its name line`,
    );
  }
  const labels = url.hostname.split('.');
  const siteFamily = labels.length > 2 ? labels.slice(1).join('.') : url.hostname;
  return { site: url, pagesHost: `${name}.pages.dev`, siteFamily };
}

interface AddressedTexts {
  readonly address: DocsAddress;
  readonly pages: readonly string[];
  readonly texts: readonly DocsSource[];
}

interface DocsPages {
  readonly files: ReadonlySet<string>;
  readonly routes: ReadonlySet<string>;
}

const isHostOrSubdomain = (host: string, parent: string): boolean =>
  host === parent || host.endsWith(`.${parent}`);

function sourceRoute(url: URL, pages: DocsPages): string | undefined {
  const groups = docsSourceOnGitHub.exec(decodedPath(url))?.groups;
  if (groups?.['repository']?.toLowerCase() !== sourceRepository) return undefined;
  const file = groups['file']?.replace(/\/$/u, '');
  if (file === undefined) return undefined;
  if (file === docsPages.replace(/\/$/u, '')) return '/';
  return pages.files.has(file) ? pageRoute(file) : undefined;
}

function withoutTrailingPunctuation(target: string): string {
  let end = target.length;
  while (end > 0 && trailingPunctuation.has(target.charAt(end - 1))) end -= 1;
  return target.slice(0, end);
}

function isFileAt(path: string): boolean {
  try {
    return lstatSync(path).isFile();
  } catch (error) {
    if (error instanceof Error && 'code' in error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
    }
    throw error;
  }
}

function addressViolation({
  address: { site, pagesHost, siteFamily },
  pages,
  target,
}: {
  readonly address: DocsAddress;
  readonly pages: DocsPages;
  readonly target: string;
}): string | undefined {
  const url = URL.parse(withoutTrailingPunctuation(target));
  if (url === null || exampleHosts.test(url.hostname)) return undefined;
  const owned = (path: string, hash = url.hash): string =>
    `link ${site.origin}${path}${hash} instead, ${ownedBy}`;
  if (url.host === site.host) {
    return url.protocol === site.protocol
      ? undefined
      : `links the docs site over ${url.protocol.replace(':', '')}; ${owned(url.pathname)}`;
  }
  if (isHostOrSubdomain(url.host, pagesHost)) {
    return `links ${url.origin}, a Cloudflare Pages address of the docs site; ${owned(url.pathname)}`;
  }
  if (url.hostname === 'github.com' || url.hostname === 'www.github.com') {
    const route = sourceRoute(url, pages);
    return route === undefined
      ? undefined
      : `links the source of the docs page ${route} on GitHub; ${owned(route, '')}`;
  }
  const route = routeOf(url);
  return isHostOrSubdomain(url.hostname, siteFamily) && route !== '/' && pages.routes.has(route)
    ? `links the docs page ${route} on ${url.host}; ${owned(route)}`
    : undefined;
}

export function misaddressedDocsLinks({ address, pages, texts }: AddressedTexts): StyleViolation[] {
  const files = new Set(pages.filter((page) => page.startsWith(docsPages)));
  const docs = { files, routes: new Set([...files].map((page) => pageRoute(page))) };
  return texts.flatMap(({ file, source }) => {
    const lineNumbers = gitLineNumbers(source);
    return sourceLines(source).flatMap((text, index) =>
      [...text.matchAll(linkedAddress)].flatMap((match) => {
        const message = addressViolation({ address, pages: docs, target: match[0] });
        return message === undefined ? [] : [{ file, line: entryAt(lineNumbers, index), message }];
      }),
    );
  });
}

function trackedTexts(root: string): DocsSource[] {
  return trackedFiles(root, []).flatMap((file) => {
    if (!isFileAt(join(root, file))) return [];
    const bytes = readFileSync(join(root, file));
    return bytes.includes(0) ? [] : [{ file, source: bytes.toString('utf8') }];
  });
}

function addressChecks({
  root,
  pages,
}: {
  readonly root: string;
  readonly pages: readonly string[];
}): StyleViolation[] {
  const texts = trackedTexts(root);
  const sourceOf = (file: string): string => texts.find((text) => text.file === file)?.source ?? '';
  return misaddressedDocsLinks({
    address: docsAddress({ siteSource: sourceOf(siteConfig), pagesSource: sourceOf(pagesConfig) }),
    pages,
    texts,
  });
}

export function findDocsStyleViolations(root: string): StyleViolation[] {
  const files = trackedProse(root);
  if (!files.includes('README.md')) {
    throw new Error(
      'git ls-files found no tracked README.md, so the docs style check would read nothing; run it from the repository root',
    );
  }
  const read = (file: string): string => readFileSync(join(root, file), 'utf8');
  const hasDocsPages = files.some((file) => file.startsWith(docsPages));
  if (hasDocsPages && !files.includes(docsOverview)) {
    throw new Error(
      `git ls-files found docs pages but no tracked ${docsOverview}, so no page could be checked for a link from the overview; restore the overview at that path`,
    );
  }
  const siteChecks = hasDocsPages
    ? [
        ...unlinkedDocsPages({ pages: files, overviewSource: read(docsOverview) }),
        ...addressChecks({ root, pages: files }),
      ]
    : [];
  return [...files.flatMap((file) => checkDocsStyle({ file, source: read(file) })), ...siteChecks];
}

if (isDirectInvocation(import.meta.url)) {
  const violations = findDocsStyleViolations(process.cwd());
  reportViolations(violations.map(({ file, line, message }) => `${file}:${line}: ${message}`));
}
