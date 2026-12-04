import {
  type LexedComment,
  type LexedScan,
  lineEnd,
  lineStarts,
  locate,
} from './hash-comment-scanners.ts';

const lineSplice = /\\[ \t\f\v]*\r?\n/gu;
const loneCarriageReturn = /\r(?!\n)/u;
const controlCharacter = /[\0-\x08\x0e-\x1f\x7f]/u;
const trigraph = /\?\?[=/'()!<>-]/u;
const commentMarker = /\/[/*]/u;
const includeLine = /(?:^|\n)[ \t\f\v]*(?:#|%:)[ \t\f\v]*include[ \t\f\v]*(<[^>\n]*>)/gu;
const pasteOperator = /(?:#|%:)(?:#|%:)/u;
const pragmaOperator = /(?<![\w$])_Pragma(?![\w$])/u;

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
    else if (character === "'" && isIdentifierCharacter(text[cursor + 1])) cursor += 2;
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
  const sourceError = (offset: number, reason: string): LexedScan => ({
    syntaxError: { ...locate(starts, offset), reason },
  });
  const carriageReturn = source.search(loneCarriageReturn);
  if (carriageReturn !== -1)
    return sourceError(
      carriageReturn,
      'a carriage return with no line feed after it ends a line for the compiler and not for this scanner. End each line with a line feed',
    );
  const control = source.search(controlCharacter);
  if (control !== -1)
    return sourceError(
      control,
      'a control character is white space to some compilers and not to this scanner. Remove it, or write it as an escape such as \\x01 inside a string',
    );
  const replaced = text.search(trigraph);
  if (replaced !== -1)
    return syntaxError(
      replaced,
      'only some compiler modes replace a trigraph before they look for comments. Inside a string, write one of the question marks as \\?',
    );
  const paste = text.search(pasteOperator);
  if (paste !== -1)
    return syntaxError(
      paste,
      'a paste operator lets the compiler build a comment marker or an operator name that this scanner cannot see. Write the joined name out in full',
    );
  const pragma = text.search(pragmaOperator);
  if (pragma !== -1)
    return syntaxError(
      pragma,
      'the _Pragma operator makes the compiler read the text of a string again, where a macro can place a comment. Use a #pragma line',
    );
  const headerNameEnds = new Map(
    [...text.matchAll(includeLine)].map((line) => {
      const end = line.index + line[0].length;
      return [end - (line[1]?.length ?? 0), end];
    }),
  );
  let index = 0;
  while (index < text.length) {
    const character = text[index];
    const next = text[index + 1];
    const headerNameEnd = headerNameEnds.get(index);
    if (headerNameEnd !== undefined) {
      index = headerNameEnd;
      continue;
    }
    if (
      !isIdentifierCharacter(text[index - 1]) &&
      (/\d/u.test(character ?? '') || (character === '.' && /\d/u.test(next ?? '')))
    ) {
      index = ppNumberEnd(text, index);
      continue;
    }
    if (character === '"' || character === "'") {
      const end = literalEnd(text, index, character);
      if (end === undefined)
        return syntaxError(
          index,
          character === '"'
            ? 'a string never closes on its line. Close it on the line where it opens'
            : 'a character never closes. Close it on the line where it opens',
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
      if (close === -1) return syntaxError(index, 'a /* comment never closes. Remove the comment');
      comments.push(span(index, close + 2));
      index = close + 2;
      continue;
    }
    index += 1;
  }
  if (comments.length > 0) return { comments };
  const marker = text.search(commentMarker);
  if (marker !== -1)
    return syntaxError(
      marker,
      'a comment marker sits where this scanner reads a string, a character or a header name, and compilers do not agree on where those end. Remove the comment if it is one. Otherwise write the marker as two adjacent strings, such as "/" "/", or rename the header',
    );
  return { comments };
}
