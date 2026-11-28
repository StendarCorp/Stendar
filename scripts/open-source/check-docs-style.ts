#!/usr/bin/env node

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';

import { withoutRepositoryEnvironment } from '../security/git-environment.ts';
import { type MarkdownSegment, markdownProse } from '../security/markdown.ts';
import { isDirectInvocation, reportViolations } from '../security/yaml-config.ts';

export const properNames = [
  'Stendar Corp',
  'Stendar',
  'Coinbase Advanced Trade',
  'Coinbase',
  'Telegram Bot API',
  'Telegram',
  'Grok Bot',
  'Grok',
  'Cloudflare Access',
  'Cloudflare Pages',
  'Cloudflare Tunnel',
  'Cloudflare',
  'Tailscale Serve',
  'Tailscale',
  'Take control',
  'Linux',
  'Windows Hello',
  'Windows',
  'Touch ID',
  'Ubuntu',
  'Debian',
  'Node',
  'Ed25519',
] as const;

const skippedPrefixes = ['.agents/', '.claude/'];
const markdownFile = /\.mdx?$/iu;
const frontMatterTitle = /^---\r?\n(?:[^\r\n]*\r?\n)*?title:[ \t]*(.+?)[ \t]*\r?\n/u;
const word = /[A-Za-z][A-Za-z0-9'.-]*/gu;
const acronym = /^[A-Z][A-Z0-9]+s?$/u;
const innerCapital = /^[A-Za-z][a-z0-9]*[A-Z]/u;
const escapedName = (name: string): string => name.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
const properName = new RegExp(`\\b(?:${properNames.map(escapedName).join('|')})\\b`, 'gu');

export interface StyleViolation {
  readonly file: string;
  readonly line: number;
  readonly message: string;
}

const proseText = (segments: readonly MarkdownSegment[]): string =>
  segments.map((segment) => (segment.code ? ' ' : segment.value)).join('');

function unquoted(title: string): string {
  const quoted = /^(["'])(.*)\1$/u.exec(title);
  return quoted?.[2] ?? title;
}

export function capitalizedWords(text: string): string[] {
  const words = text.replace(properName, ' ').match(word) ?? [];
  const firstWord = text.match(word)?.[0];
  const rest = words[0] === firstWord ? words.slice(1) : words;
  return rest.filter(
    (candidate) =>
      /^[A-Z]/u.test(candidate) && !acronym.test(candidate) && !innerCapital.test(candidate),
  );
}

function headingViolation(file: string, line: number, text: string): StyleViolation[] {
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

export function checkDocsStyle(file: string, source: string): StyleViolation[] {
  const violations: StyleViolation[] = [];
  const title = frontMatterTitle.exec(source)?.[1];
  if (title !== undefined) {
    const line = source.slice(0, source.indexOf(title)).split('\n').length;
    violations.push(...headingViolation(file, line, unquoted(title)));
  }
  for (const block of markdownProse(source)) {
    if (block.kind === 'heading')
      violations.push(...headingViolation(file, block.line, proseText(block.segments)));
  }
  return violations;
}

export function trackedProse(root: string): string[] {
  return execFileSync('git', ['ls-files', '-z', '--', '*.md', '*.mdx'], {
    cwd: root,
    encoding: 'utf8',
    env: withoutRepositoryEnvironment(process.env),
  })
    .split('\0')
    .filter(
      (file) =>
        markdownFile.test(file) && !skippedPrefixes.some((prefix) => file.startsWith(prefix)),
    );
}

export function findDocsStyleViolations(root: string): StyleViolation[] {
  const files = trackedProse(root);
  if (!files.includes('README.md')) {
    throw new Error(
      'git ls-files found no tracked README.md, so the docs style check would read nothing; run it from the repository root',
    );
  }
  return files.flatMap((file) => checkDocsStyle(file, readFileSync(join(root, file), 'utf8')));
}

if (isDirectInvocation(import.meta.url)) {
  const violations = findDocsStyleViolations(process.cwd());
  reportViolations(violations.map(({ file, line, message }) => `${file}:${line}: ${message}`));
  if (violations.length === 0)
    process.stdout.write('Every documentation heading uses sentence case.\n');
}
