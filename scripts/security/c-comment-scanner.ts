import type { LexedComment, LexedScan } from './hash-comment-scanners.ts';

function lineStarts(source: string): number[] {
  const starts = [0];
  for (let index = 0; index < source.length; index += 1)
    if (source.charCodeAt(index) === 10) starts.push(index + 1);
  return starts;
}

function locate(
  starts: readonly number[],
  offset: number,
): { readonly line: number; readonly column: number } {
  let low = 0;
  let high = starts.length - 1;
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if ((starts[middle] ?? 0) <= offset) low = middle;
    else high = middle - 1;
  }
  return { line: low + 1, column: offset - (starts[low] ?? 0) + 1 };
}

function lineCommentEnd(source: string, offset: number): number {
  let index = offset;
  while (index < source.length) {
    const newline = source.indexOf('\n', index);
    if (newline === -1) return source.length;
    let before = newline - 1;
    if (before >= offset && source.charCodeAt(before) === 13) before -= 1;
    if (before < offset || source[before] !== '\\')
      return newline > offset && source.charCodeAt(newline - 1) === 13 ? newline - 1 : newline;
    index = newline + 1;
  }
  return source.length;
}

function literalEnd(source: string, offset: number, quote: string): number | undefined {
  let cursor = offset + 1;
  while (cursor < source.length && source[cursor] !== quote) {
    if (source[cursor] === '\\') {
      cursor += 2;
      continue;
    }
    if (source[cursor] === '\n') return undefined;
    cursor += 1;
  }
  return source[cursor] === quote ? cursor + 1 : undefined;
}

export function scanCComments(source: string): LexedScan {
  const starts = lineStarts(source);
  const comments: LexedComment[] = [];
  const span = (start: number, end: number): LexedComment => ({
    start,
    end,
    ...locate(starts, start),
    text: source.slice(start, end),
  });
  const syntaxError = (offset: number, reason: string): LexedScan => ({
    syntaxError: { ...locate(starts, offset), reason },
  });
  let index = 0;
  while (index < source.length) {
    const character = source[index];
    const next = source[index + 1];
    if (character === '"' || character === "'") {
      const end = literalEnd(source, index, character);
      if (end === undefined)
        return syntaxError(
          index,
          character === '"' ? 'a string never closes on its line' : 'a character never closes',
        );
      index = end;
      continue;
    }
    if (character === '/' && next === '/') {
      const end = lineCommentEnd(source, index);
      comments.push(span(index, end));
      index = end;
      continue;
    }
    if (character === '/' && next === '*') {
      const close = source.indexOf('*/', index + 2);
      if (close === -1) return syntaxError(index, 'a /* comment never closes');
      comments.push(span(index, close + 2));
      index = close + 2;
      continue;
    }
    index += 1;
  }
  return { comments };
}
