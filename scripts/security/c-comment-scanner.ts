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
const headerNameContext =
  /(?:^|\n)[ \t\f\v]*(?:#|%:)[ \t\f\v]*(?:include|include_next|import|embed)\b[ \t\f\v]*|\b__has_(?:include|include_next|embed)\b[ \t\f\v]*\([ \t\f\v]*/gu;

function unreadableHeaderName(text: string): number | undefined {
  for (const context of text.matchAll(headerNameContext)) {
    const start = context.index + context[0].length;
    const close = text[start] === '<' ? '>' : text[start] === '"' ? '"' : undefined;
    if (close === undefined) continue;
    const end = text.indexOf(close, start + 1);
    const line = lineEnd(text, start);
    if (end === -1 || end > line) continue;
    const name = text.slice(start + 1, end);
    if (close === '>' ? /['"]|\/\*|\/\//u.test(name) : name.includes('\\')) return start;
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
  const headerName = unreadableHeaderName(text);
  if (headerName !== undefined)
    return syntaxError(
      headerName,
      'a header name holds a quote, a backslash or a comment marker, which the compiler reads as part of the name only where it expects a header',
    );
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
