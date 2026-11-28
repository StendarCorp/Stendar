#!/usr/bin/env node

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';

import { withoutRepositoryEnvironment } from '../security/git-environment.ts';
import { type MarkdownSegment, markdownProse } from '../security/markdown.ts';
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
      message: `heading "${text.trim()}" capitalizes ${words.map((name) => `"${name}"`).join(', ')}; use sentence case, as AGENTS.md "Writing" asks, or add a proper name to properNames in scripts/open-source/check-docs-style.ts`,
    },
  ];
}

const isUserDoc = (file: string): boolean =>
  file.startsWith(userDocsPrefix) || rootUserDocs.has(file);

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

export function checkDocsStyle({ file, source }: DocsSource): StyleViolation[] {
  return markdownProse(source).flatMap((block) => {
    if (block.kind !== 'paragraph')
      return headingViolation({ file, line: block.line, text: proseText(block.segments) });
    if (!isUserDoc(file)) return [];
    const length = block.segments.reduce((total, segment) => total + [...segment.value].length, 0);
    return paragraphViolation({ file, line: block.line, length });
  });
}

function trackedProse(root: string): string[] {
  return execFileSync('git', ['ls-files', '-z', '--', '*.md', '*.mdx'], {
    cwd: root,
    encoding: 'utf8',
    env: withoutRepositoryEnvironment(process.env),
  })
    .split('\0')
    .filter((file) => file !== '' && !skippedPrefixes.some((prefix) => file.startsWith(prefix)));
}

export function findDocsStyleViolations(root: string): StyleViolation[] {
  const files = trackedProse(root);
  if (!files.includes('README.md')) {
    throw new Error(
      'git ls-files found no tracked README.md, so the docs style check would read nothing; run it from the repository root',
    );
  }
  return files.flatMap((file) =>
    checkDocsStyle({ file, source: readFileSync(join(root, file), 'utf8') }),
  );
}

if (isDirectInvocation(import.meta.url)) {
  const violations = findDocsStyleViolations(process.cwd());
  reportViolations(violations.map(({ file, line, message }) => `${file}:${line}: ${message}`));
}
