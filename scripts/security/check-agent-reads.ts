#!/usr/bin/env node

import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import process from 'node:process';

import { markdownCode, sourceLines as splitLines } from './markdown.ts';
import { isDirectInvocation, reportViolations } from './yaml-config.ts';

const instructionFiles = ['AGENTS.md', 'CLAUDE.md', 'CONTRIBUTING.md'];
const instructionDirectories = ['.agents', '.claude'];
export const instructionRoots = [...instructionFiles, ...instructionDirectories];
const instructionFile = /\.mdc?$/i;
const skippedDirectories = new Set(['node_modules', '.git']);
const filterGuide = '.agents/docs/issue-tracker.md#outside-text';
const maintainerFilter =
  '.author_association == "OWNER" or .author_association == "MEMBER" or .author_association == "COLLABORATOR"';
const textFields = new Set([
  'body',
  'title',
  'comments',
  'reviews',
  'latestReviews',
  'commits',
  'headRefName',
  'files',
]);
const textToken = /\b(?:body|bodyText|bodyHTML|title|message)\b/;
const outsidePath = /(?:^|\/)(?:issues|pulls|comments|compare)(?:[/?]|$)/;
const commandStart = /\b(?:gh|watch-pr)\b/gu;
const writeMethod = /^(?:POST|PATCH|PUT|DELETE)$/i;
const valueFlags = new Set([
  '-X',
  '--method',
  '-H',
  '--header',
  '-f',
  '--raw-field',
  '-F',
  '--field',
  '-q',
  '--jq',
  '-t',
  '--template',
  '-p',
  '--preview',
  '--input',
  '--cache',
  '--hostname',
]);

interface CodeLine {
  readonly line: number;
  readonly code: string;
}

function blockCommands({
  line,
  lines,
}: {
  readonly line: number;
  readonly lines: readonly string[];
}): CodeLine[] {
  const commands: CodeLine[] = [];
  const pending: string[] = [];
  lines.forEach((text, offset) => {
    const continued = text.endsWith('\\');
    pending.push(continued ? text.slice(0, -1) : text);
    if (!continued) {
      commands.push({ line: line + offset - pending.length + 1, code: pending.join(' ') });
      pending.length = 0;
    }
  });
  if (pending.length > 0)
    commands.push({ line: line + lines.length - pending.length, code: pending.join(' ') });
  return commands;
}

function codeLines(content: string): CodeLine[] {
  const code = markdownCode(content);
  const blockLines = new Set(
    code
      .filter(({ block }) => block)
      .flatMap(({ line, lines }) => lines.map((_, offset) => line + offset)),
  );
  const sourceLines = splitLines(content).flatMap((text, index) =>
    blockLines.has(index + 1)
      ? []
      : [
          text,
          ...[...text.matchAll(commandStart)].map(({ index: at }, match, starts) =>
            text.slice(at, starts[match + 1]?.index),
          ),
        ].map((code) => ({ line: index + 1, code })),
  );
  return [
    ...code.flatMap((entry) =>
      entry.block
        ? blockCommands(entry)
        : [{ line: entry.line, code: String(entry.lines[0]).trim() }],
    ),
    ...sourceLines,
  ];
}

function words(command: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: string | null = null;
  for (const character of command) {
    if (quote) {
      if (character === quote) quote = null;
      else current += character;
    } else if (character === "'" || character === '"') {
      quote = character;
    } else if (/\s/.test(character)) {
      if (current) tokens.push(current);
      current = '';
    } else {
      current += character;
    }
  }
  if (current) tokens.push(current);
  return tokens;
}

function simpleCommands(code: string): string[] {
  const commands: string[] = [];
  let current = '';
  let quote: string | null = null;
  for (let index = 0; index < code.length; index += 1) {
    const character = code.charAt(index);
    if (quote) {
      if (character === quote) quote = null;
      current += character;
    } else if (character === "'" || character === '"') {
      quote = character;
      current += character;
    } else if (/[;|&()`]/.test(character)) {
      commands.push(current);
      current = '';
    } else {
      current += character;
    }
  }
  commands.push(current);
  return commands.map((command) => command.replace(/\$$/, '').trim()).filter(Boolean);
}

function apiArguments(tokens: readonly string[]): {
  endpoint: string | null;
  flag: (...names: string[]) => string[];
} {
  const flags = new Map<string, string[]>();
  let endpoint: string | null = null;
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index] ?? '';
    const equals = token.indexOf('=');
    const name = token.startsWith('-') && equals > 0 ? token.slice(0, equals) : token;
    if (valueFlags.has(name)) {
      const value = name === token ? (tokens[(index += 1)] ?? '') : token.slice(equals + 1);
      flags.set(name, [...(flags.get(name) ?? []), value]);
    } else if (!token.startsWith('-') && endpoint === null) {
      endpoint = token;
    }
  }
  return { endpoint, flag: (...names) => names.flatMap((name) => flags.get(name) ?? []) };
}

function filtersOnMaintainers(command: string): boolean {
  return (
    command.includes(maintainerFilter) &&
    !/\bnot\b/.test(command) &&
    !/author_association\s*!=/.test(command)
  );
}

function readsNoText(jq: string): boolean {
  if (textToken.test(jq)) return false;
  const last = (jq.split('|').pop() ?? '').trim();
  if (/==|!=|\blength$/.test(last)) return true;
  return /^(?:\{.*\}|\[.*\]|(?:\.\w+|\.\[\d*\])*\.\w+)$/.test(last);
}

function apiViolations(where: string, command: string, tokens: readonly string[]): string[] {
  const { endpoint, flag } = apiArguments(tokens);
  if (flag('-X', '--method').some((method) => writeMethod.test(method))) return [];
  if (endpoint === null) return [];
  if (endpoint === 'graphql') {
    const query = flag('-f', '--raw-field', '-F', '--field').join(' ');
    return /\bmutation\b/.test(query) || !textToken.test(query)
      ? []
      : [
          `${where} reads text through a gh api graphql query; query only ids, states and logins, and read text through the filtered commands in ${filterGuide}`,
        ];
  }
  if (!/^[\w{]/.test(endpoint)) {
    return [
      `${where} calls gh api on ${endpoint}, which names no endpoint the check can read; write the endpoint path out`,
    ];
  }
  if (!outsidePath.test(endpoint) || filtersOnMaintainers(command)) return [];
  const jq = flag('-q', '--jq');
  const textFree = jq.length > 0 && jq.every(readsNoText) && flag('-t', '--template').length === 0;
  return textFree
    ? []
    : [
        `${where} reads ${endpoint} through gh api without the author filter; select on ${maintainerFilter} as ${filterGuide} does, or pass a --jq that returns only fields with no text`,
      ];
}

function viewViolations(
  where: string,
  group: string,
  action: string,
  tokens: readonly string[],
): string[] {
  const at = tokens.findIndex((token) => token === '--json' || token.startsWith('--json='));
  const list = at === -1 ? null : (tokens[at] ?? '').split('=')[1] || tokens[at + 1] || '';
  const violations: string[] = [];
  if (tokens.includes('--comments')) {
    violations.push(
      `${where} reads comments with gh ${group} ${action} --comments, which prints text from any account; use the filtered comment commands in ${filterGuide}`,
    );
  } else if (list === null) {
    violations.push(
      `${where} runs gh ${group} ${action} without --json, which prints titles and bodies from any account; use the filtered commands in ${filterGuide}, or --json with fields that carry no text`,
    );
  }
  for (const field of (list ?? '').split(',').filter((name) => textFields.has(name))) {
    violations.push(
      `${where} reads the ${field} field through gh ${group} ${action}, which carries text from any account; use the filtered commands in ${filterGuide}`,
    );
  }
  return violations;
}

function commandViolations(where: string, command: string): string[] {
  const tokens = words(command);
  const violations: string[] = [];
  const gh = tokens.indexOf('gh');
  const [group, action] = gh === -1 ? [] : tokens.slice(gh + 1, gh + 3);
  if (group === 'pr' && action === 'checkout') {
    violations.push(
      `${where} checks out a pull request with gh pr checkout; read a maintainer's pull request through the filtered commands in ${filterGuide}, and never check out an outside one`,
    );
  }
  if ((group === 'issue' || group === 'pr') && (action === 'view' || action === 'list')) {
    violations.push(...viewViolations(where, group, action, tokens));
  }
  if (group === 'api') violations.push(...apiViolations(where, command, tokens.slice(gh + 2)));
  const watcher = tokens.some((token) => /(?:^|\/)watch-pr(?:\/cli\.ts)?$/.test(token));
  if (watcher && !(tokens.includes('--status-only') && tokens.includes('--pretty'))) {
    violations.push(
      `${where} runs watch-pr without --status-only --pretty, whose JSON and blocker output carry comment text from any account; pass both flags`,
    );
  }
  return violations;
}

export function findAgentReadViolations(file: string, content: string): string[] {
  const violations = codeLines(content).flatMap(({ line, code }) =>
    simpleCommands(code).flatMap((command) => commandViolations(`${file}:${line}`, command)),
  );
  return [...new Set(violations)].sort(
    (left, right) => Number(/:(\d+) /u.exec(left)?.[1]) - Number(/:(\d+) /u.exec(right)?.[1]),
  );
}

function collectFiles(path: string): string[] {
  if (!existsSync(path)) return [];
  const stat = lstatSync(path);
  if (stat.isSymbolicLink()) return [];
  if (!stat.isDirectory()) return instructionFile.test(path) ? [path] : [];
  return readdirSync(path)
    .filter((name) => !skippedDirectories.has(name))
    .sort()
    .flatMap((name) => collectFiles(join(path, name)));
}

export function listInstructionFiles(root: string): string[] {
  return instructionRoots.flatMap((entry) => collectFiles(join(root, entry)));
}

export function findRepositoryAgentReadViolations(root: string): string[] {
  if (!existsSync(join(root, 'AGENTS.md'))) {
    return [
      `${relative(process.cwd(), root) || '.'} has no AGENTS.md, so it is not the repository root; run the check from the root or pass the root path`,
    ];
  }
  return listInstructionFiles(root).flatMap((path) =>
    findAgentReadViolations(relative(process.cwd(), path), readFileSync(path, 'utf8')),
  );
}

if (isDirectInvocation(import.meta.url)) {
  reportViolations(findRepositoryAgentReadViolations(process.argv[2] ?? process.cwd()));
}
