import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { gfm } from 'micromark-extension-gfm';

type MarkdownRoot = ReturnType<typeof fromMarkdown>;
type MarkdownNode = MarkdownRoot | MarkdownRoot['children'][number];
type HtmlNode = Extract<MarkdownNode, { type: 'html' }>;

export interface MarkdownLink {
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
    for (const target of urls) targets.push({ line, endLine: line, target });
  }
  return targets;
}

export function markdownLinks(source: string): MarkdownLink[] {
  const targets: MarkdownLink[] = [];
  visit(parse(source), (node) => {
    if (node.type === 'link' || node.type === 'image' || node.type === 'definition')
      targets.push({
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

export interface MarkdownSegment {
  readonly code: boolean;
  readonly value: string;
}

export interface MarkdownProse {
  readonly kind: 'heading' | 'paragraph';
  readonly line: number;
  readonly segments: readonly MarkdownSegment[];
}

const frontMatterBlock = /^---\r?\n[\s\S]*?\r?\n---(?=\r?\n|$)/u;

function withoutFrontMatter(source: string): string {
  return source.replace(frontMatterBlock, (block) => block.replace(/[^\r\n]/gu, ''));
}

function segmentsOf(node: MarkdownNode): MarkdownSegment[] {
  if (node.type === 'inlineCode') return [{ code: true, value: node.value }];
  if (node.type === 'text') return [{ code: false, value: node.value }];
  if (node.type === 'break') return [{ code: false, value: ' ' }];
  if ('children' in node) return node.children.flatMap(segmentsOf);
  return [];
}

export function markdownProse(source: string): MarkdownProse[] {
  const prose: MarkdownProse[] = [];
  visit(parse(withoutFrontMatter(source)), (node) => {
    if (node.type === 'heading' || node.type === 'paragraph')
      prose.push({
        kind: node.type,
        line: positionOf(node).start.line,
        segments: segmentsOf(node),
      });
  });
  return prose.sort((left, right) => left.line - right.line);
}
