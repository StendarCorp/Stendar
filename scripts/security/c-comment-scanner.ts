import {
  type LexedComment,
  type LexedScan,
  lineEnd,
  lineStarts,
  locate,
} from './hash-comment-scanners.ts';

const lineSplice = /\\[ \t\f\v]*\r?\n/gu;
const loneCarriageReturn = /\r(?!\n)/u;
const trigraph = /\?\?[=/'()!<>-]/u;
const directiveLine = /^([ \t\f\v]*(?:#|%:)[ \t\f\v]*)([A-Za-z_]\w*)?([^\n]*)$/u;
const conditionDirectives = ['if', 'ifdef', 'ifndef', 'elif', 'elifdef', 'elifndef'];
const tokenDirectives = ['define', 'undef'];
const readDirectives = new Set([
  ...conditionDirectives,
  ...tokenDirectives,
  'include',
  'else',
  'endif',
  'error',
  'warning',
  'pragma',
  'line',
]);
const headerTest = /\b__has_(?:include|include_next|embed)\b/u;
const angleSpan = /<[^>]*>/gu;
const rawStringPrefix = /(?<![\w$])(?:u8|u|U|L)?R$/u;

const unreadDirective =
  'this scanner reads only the standard directives, and any other line that starts with a number sign can change how the compiler reads its text';
const unreadableHeaderName =
  'a directive holds a quote or a comment marker between angle brackets, or a double quote and a backslash, and the compiler reads those as part of a header name only where it expects one';
const headerTestOutsideCondition =
  'a has-include test outside a condition directive makes the compiler read a header name where this scanner reads ordinary code';

function unreadableLine(
  line: string,
): { readonly column: number; readonly reason: string } | undefined {
  const directive = directiveLine.exec(line);
  const [, lead = '', name, rest = ''] = directive ?? [];
  const tested = headerTest.exec(line);
  if (directive === null)
    return tested === null
      ? undefined
      : { column: tested.index, reason: headerTestOutsideCondition };
  const column = lead.length;
  if (name === undefined)
    return rest.trim() === '' ? undefined : { column, reason: unreadDirective };
  if (!readDirectives.has(name)) return { column, reason: unreadDirective };
  if (tested !== null && !conditionDirectives.includes(name))
    return { column: tested.index, reason: headerTestOutsideCondition };
  if (tokenDirectives.includes(name)) return undefined;
  if (rest.includes('"') && rest.includes('\\')) return { column, reason: unreadableHeaderName };
  for (const [span] of rest.matchAll(angleSpan))
    if (/['"]|\/\*|\/\//u.test(span)) return { column, reason: unreadableHeaderName };
  return undefined;
}

function unreadableDirective(
  text: string,
): { readonly offset: number; readonly reason: string } | undefined {
  let start = 0;
  for (const line of text.split('\n')) {
    const unreadable = unreadableLine(line);
    if (unreadable !== undefined)
      return { offset: start + unreadable.column, reason: unreadable.reason };
    start += line.length + 1;
  }
  return undefined;
}

function spliceLines(source: string): {
  readonly text: string;
  readonly sourceOffsets: readonly number[];
} {
  const sourceOffsets: number[] = [];
  let text = '';
  let cursor = 0;
  for (const splice of source.matchAll(lineSplice)) {
    for (let offset = cursor; offset < splice.index; offset += 1) sourceOffsets.push(offset);
    text += source.slice(cursor, splice.index);
    cursor = splice.index + splice[0].length;
  }
  for (let offset = cursor; offset < source.length; offset += 1) sourceOffsets.push(offset);
  return { text: text + source.slice(cursor), sourceOffsets };
}

const isIdentifierCharacter = (character: string | undefined): boolean =>
  character !== undefined && /[\w$]/u.test(character);

function ppNumberEnd(text: string, offset: number): number {
  let cursor = offset + 1;
  while (cursor < text.length) {
    const character = text[cursor];
    if (/[eEpP]/u.test(character ?? '') && /[+-]/u.test(text[cursor + 1] ?? '')) cursor += 2;
    else if (character === '.' || isIdentifierCharacter(character)) cursor += 1;
    else return cursor;
  }
  return cursor;
}

function literalEnd(text: string, offset: number, quote: string): number | undefined {
  let cursor = offset + 1;
  while (cursor < text.length && text[cursor] !== quote) {
    if (text[cursor] === '\\') {
      cursor += 2;
      continue;
    }
    if (text[cursor] === '\n') return undefined;
    cursor += 1;
  }
  return text[cursor] === quote ? cursor + 1 : undefined;
}

export function scanCComments(source: string): LexedScan {
  const starts = lineStarts(source);
  const { text, sourceOffsets } = spliceLines(source);
  const sourceOffset = (offset: number): number => sourceOffsets[offset] ?? source.length;
  const comments: LexedComment[] = [];
  const span = (start: number, end: number): LexedComment => {
    const sourceStart = sourceOffset(start);
    const sourceEnd = sourceOffset(end - 1) + 1;
    return {
      start: sourceStart,
      end: sourceEnd,
      ...locate(starts, sourceStart),
      text: source.slice(sourceStart, sourceEnd),
    };
  };
  const syntaxError = (offset: number, reason: string): LexedScan => ({
    syntaxError: { ...locate(starts, sourceOffset(offset)), reason },
  });
  const carriageReturn = source.search(loneCarriageReturn);
  if (carriageReturn !== -1)
    return {
      syntaxError: {
        ...locate(starts, carriageReturn),
        reason:
          'a carriage return with no line feed after it ends a line for the compiler and not for this scanner',
      },
    };
  const replaced = text.search(trigraph);
  if (replaced !== -1)
    return syntaxError(
      replaced,
      'only some compiler modes replace a trigraph before they look for comments',
    );
  const directive = unreadableDirective(text);
  if (directive !== undefined) return syntaxError(directive.offset, directive.reason);
  let index = 0;
  while (index < text.length) {
    const character = text[index];
    const next = text[index + 1];
    if (
      !isIdentifierCharacter(text[index - 1]) &&
      (/\d/u.test(character ?? '') || (character === '.' && /\d/u.test(next ?? '')))
    ) {
      index = ppNumberEnd(text, index);
      if (text[index] === "'")
        return syntaxError(
          index,
          'a quote directly after a number is a digit separator in C23 and opens a character in C17',
        );
      continue;
    }
    if (character === '"' && rawStringPrefix.test(text.slice(Math.max(0, index - 4), index)))
      return syntaxError(
        index,
        'a string directly after an R prefix is a raw string in GNU C and an ordinary string in ISO C',
      );
    if (character === '"' || character === "'") {
      const end = literalEnd(text, index, character);
      if (end === undefined)
        return syntaxError(
          index,
          character === '"' ? 'a string never closes on its line' : 'a character never closes',
        );
      index = end;
      continue;
    }
    if (character === '/' && next === '/') {
      const end = lineEnd(text, index);
      comments.push(span(index, end));
      index = end;
      continue;
    }
    if (character === '/' && next === '*') {
      const close = text.indexOf('*/', index + 2);
      if (close === -1) return syntaxError(index, 'a /* comment never closes');
      comments.push(span(index, close + 2));
      index = close + 2;
      continue;
    }
    index += 1;
  }
  return { comments };
}
