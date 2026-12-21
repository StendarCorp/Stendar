import { posix } from 'node:path';

import GithubSlugger from 'github-slugger';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { gfm } from 'micromark-extension-gfm';
import { parseFragment, type DefaultTreeAdapterTypes } from 'parse5';
import { isMap, isScalar, LineCounter, parseDocument } from 'yaml';

type MarkdownRoot = ReturnType<typeof fromMarkdown>;
type MarkdownNode = MarkdownRoot | MarkdownRoot['children'][number];
type HtmlNode = Extract<MarkdownNode, { type: 'html' }>;

export interface MarkdownLink {
  readonly kind: 'link' | 'image' | 'definition' | 'html';
  readonly line: number;
  readonly endLine: number;
  readonly target: string;
}

export interface MarkdownCode {
  readonly line: number;
  readonly lines: string[];
  readonly block?: true;
}

const htmlLinkAttribute =
  /\s(href|src|srcset|poster)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>{][^\s"'>]*))/giu;

function parse(source: string): MarkdownRoot {
  return fromMarkdown(source, {
    extensions: [gfm()],
    mdastExtensions: [gfmFromMarkdown()],
  });
}

function visit(node: MarkdownNode, onNode: (node: MarkdownNode) => void): void {
  onNode(node);
  if ('children' in node) for (const child of node.children) visit(child, onNode);
}

function positionOf(node: MarkdownNode): NonNullable<MarkdownNode['position']> {
  if (node.position === undefined) throw new TypeError(`the ${node.type} node has no position`);
  return node.position;
}

const lineBreak = /\r\n|\r|\n/u;
export const sourceLines = (text: string): string[] => text.split(lineBreak);

export const entryAt = <Item>(items: readonly Item[], index: number): Item => {
  const item = items[index];
  if (item === undefined) throw new RangeError(`expected an entry at index ${String(index)}`);
  return item;
};

export function gitLineNumbers(source: string): number[] {
  const numbers = [1];
  let line = 1;
  for (const [separator] of source.matchAll(new RegExp(lineBreak, 'gu'))) {
    if (separator.endsWith('\n')) line += 1;
    numbers.push(line);
  }
  return numbers;
}
const lineCount = (text: string): number => sourceLines(text).length;

function htmlTargets(node: HtmlNode): MarkdownLink[] {
  const targets: MarkdownLink[] = [];
  for (const match of node.value.matchAll(htmlLinkAttribute)) {
    const at = match.index + match[0].search(/\S/u);
    const line = positionOf(node).start.line + lineCount(node.value.slice(0, at)) - 1;
    const value = match[2] ?? match[3] ?? match[4] ?? '';
    const urls =
      match[1]?.toLowerCase() === 'srcset'
        ? value
            .split(',')
            .map((candidate) => candidate.trim().split(/\s+/u)[0])
            .filter((url): url is string => Boolean(url))
        : [value];
    for (const target of urls) targets.push({ kind: 'html', line, endLine: line, target });
  }
  return targets;
}

export function markdownLinks(source: string): MarkdownLink[] {
  const targets: MarkdownLink[] = [];
  visit(parse(source), (node) => {
    if (node.type === 'link' || node.type === 'image' || node.type === 'definition')
      targets.push({
        kind: node.type,
        line: positionOf(node).start.line,
        endLine: positionOf(node).end.line,
        target: node.url,
      });
    else if (node.type === 'html') targets.push(...htmlTargets(node));
  });
  return targets.sort((left, right) => left.line - right.line);
}

export function markdownCode(source: string): MarkdownCode[] {
  const code: MarkdownCode[] = [];
  visit(parse(source), (node) => {
    if (node.type === 'inlineCode')
      code.push({ line: positionOf(node).start.line, lines: [node.value] });
    else if (node.type === 'code') {
      const lines = sourceLines(node.value);
      const position = positionOf(node);
      const spanned = position.end.line - position.start.line + 1;
      const first = position.start.line + (spanned > lines.length ? 1 : 0);
      code.push({ line: first, lines, block: true });
    }
  });
  return code.sort((left, right) => left.line - right.line);
}

const withoutPositions = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(withoutPositions);
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => key !== 'position')
      .map(([key, item]) => [key, withoutPositions(item)]),
  );
};

export const markdownTree = (source: string): unknown => withoutPositions(parse(source));

export interface MarkdownSegment {
  readonly kind: 'text' | 'code';
  readonly value: string;
}

export interface MarkdownProse {
  readonly kind: 'title' | 'heading' | 'paragraph';
  readonly line: number;
  readonly segments: readonly MarkdownSegment[];
}

const frontMatterBlock = new RegExp(
  `^---(?:${lineBreak.source})([\\s\\S]*?)(?:${lineBreak.source})---(?=${lineBreak.source}|$)`,
  'u',
);

function withoutFrontMatter(source: string): string {
  return source.replace(frontMatterBlock, (block) => block.replace(/[^\r\n]/gu, ''));
}

function frontMatterTitle(source: string): MarkdownProse[] {
  const body = frontMatterBlock.exec(source)?.[1];
  if (body === undefined) return [];
  const lineCounter = new LineCounter();
  const document = parseDocument(sourceLines(body).join('\n'), { lineCounter });
  if (!isMap(document.contents)) return [];
  const pair = document.contents.items.find(
    (item) => isScalar(item.key) && item.key.value === 'title',
  );
  if (pair === undefined || !isScalar(pair.key) || !isScalar(pair.value)) return [];
  const value = pair.value.value;
  if (typeof value !== 'string' || pair.key.range === undefined || pair.key.range === null)
    return [];
  return [
    {
      kind: 'title',
      line: lineCounter.linePos(pair.key.range[0]).line + 1,
      segments: [{ kind: 'text', value }],
    },
  ];
}

function segmentsOf(node: MarkdownNode, skipLinks: boolean): MarkdownSegment[] {
  if (skipLinks && (node.type === 'link' || node.type === 'linkReference'))
    return [{ kind: 'text', value: ' ' }];
  if (node.type === 'inlineCode') return [{ kind: 'code', value: node.value }];
  if (node.type === 'text') return [{ kind: 'text', value: node.value }];
  if (node.type === 'break') return [{ kind: 'text', value: ' ' }];
  if ('children' in node) return node.children.flatMap((child) => segmentsOf(child, skipLinks));
  return [];
}

export function markdownSectionIds(source: string): ReadonlySet<string> {
  const sections = new Set<string>();
  const add = (id: string): void => {
    sections.add(id);
    sections.add(encodeURIComponent(id));
  };
  const inspectElement = (node: DefaultTreeAdapterTypes.ChildNode): void => {
    if (!('tagName' in node)) return;
    for (const { name, value } of node.attrs)
      if (name === 'id' || (node.tagName === 'a' && name === 'name')) add(value);
    node.childNodes.forEach(inspectElement);
  };
  const slugger = new GithubSlugger();
  visit(parse(withoutFrontMatter(source)), (node) => {
    if (node.type === 'heading')
      add(
        slugger.slug(
          segmentsOf(node, false)
            .map(({ value }) => value)
            .join(''),
        ),
      );
    else if (node.type === 'html') parseFragment(node.value).childNodes.forEach(inspectElement);
  });
  return sections;
}

export function markdownProse(source: string, { skipLinks = false } = {}): MarkdownProse[] {
  const prose = frontMatterTitle(source);
  visit(parse(withoutFrontMatter(source)), (node) => {
    if (node.type === 'heading' || node.type === 'paragraph')
      prose.push({
        kind: node.type,
        line: positionOf(node).start.line,
        segments: segmentsOf(node, skipLinks),
      });
  });
  return prose.sort((left, right) => left.line - right.line);
}

const addressedTarget = /^(?:[a-z][a-z0-9+.-]*:|#|\/\/)/iu;

export function linkedPath(file: string, target: string): string | undefined {
  if (addressedTarget.test(target)) return undefined;
  const path = (target.split('#')[0] ?? '').split('?')[0] ?? '';
  if (path === '') return undefined;
  let decoded = path;
  try {
    decoded = decodeURI(path);
  } catch (error) {
    if (!(error instanceof URIError)) throw error;
  }
  const joined = decoded.startsWith('/')
    ? decoded.slice(1)
    : posix.join(posix.dirname(file), decoded);
  return posix.normalize(joined).replace(/\/$/u, '');
}
