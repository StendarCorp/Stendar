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
  const newline = source.indexOf('\n', offset);
  const end = newline === -1 ? source.length : newline;
  return end > offset && source.charCodeAt(end - 1) === 13 ? end - 1 : end;
}

function blockCommentEnd(source: string, offset: number): number | undefined {
  let depth = 0;
  for (let index = offset; index < source.length; index += 1) {
    if (source[index] === '(' && source[index + 1] === '*') {
      depth += 1;
      index += 1;
    } else if (source[index] === '*' && source[index + 1] === ')') {
      depth -= 1;
      index += 1;
      if (depth === 0) return index + 1;
    }
  }
  return undefined;
}

export function scanTlaComments(source: string): LexedScan {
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
    if (character === '"') {
      let cursor = index + 1;
      while (cursor < source.length && source[cursor] !== '"' && source[cursor] !== '\n')
        cursor += source[cursor] === '\\' ? 2 : 1;
      if (source[cursor] !== '"') return syntaxError(index, 'a string never closes on its line');
      index = cursor + 1;
      continue;
    }
    if (character === '\\' && next === '*') {
      const end = lineCommentEnd(source, index);
      comments.push(span(index, end));
      index = end;
      continue;
    }
    if (character === '(' && next === '*') {
      const end = blockCommentEnd(source, index);
      if (end === undefined) return syntaxError(index, 'a (* comment never closes');
      comments.push(span(index, end));
      index = end;
      continue;
    }
    index += 1;
  }
  return { comments };
}
