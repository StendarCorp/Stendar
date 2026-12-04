export type LexedComment = {
  readonly start: number;
  readonly end: number;
  readonly line: number;
  readonly column: number;
  readonly text: string;
};

export type LexedScan =
  | { readonly comments: readonly LexedComment[]; readonly syntaxError?: undefined }
  | {
      readonly syntaxError: {
        readonly line: number;
        readonly column: number;
        readonly reason: string;
      };
      readonly comments?: undefined;
    };

type Heredoc = { readonly delimiter: string; readonly stripTabs: boolean; readonly next: number };

type LineMatch = { readonly offset: number } | { readonly syntaxError: string } | undefined;

type ShellContext =
  | { readonly kind: 'command'; depth: number; readonly closer?: ')' | '`' }
  | { readonly kind: 'arithmetic'; depth: number }
  | { readonly kind: 'parameter' }
  | { readonly kind: 'double-quote' }
  | { readonly kind: 'single-quote' }
  | { readonly kind: 'ansi-quote' };

const operatorCharacters = new Set([';', '&', '|', '(', ')', '<', '>']);

export function lineStarts(source: string): number[] {
  const starts = [0];
  for (let index = 0; index < source.length; index += 1)
    if (source.charCodeAt(index) === 10) starts.push(index + 1);
  return starts;
}

export function locate(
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

export function lineEnd(source: string, offset: number): number {
  const newline = source.indexOf('\n', offset);
  const end = newline === -1 ? source.length : newline;
  return end > offset && source.charCodeAt(end - 1) === 13 ? end - 1 : end;
}

function commentSpan(
  source: string,
  starts: readonly number[],
  start: number,
  end = lineEnd(source, start),
): LexedComment {
  return { start, end, ...locate(starts, start), text: source.slice(start, end) };
}

function startsWordAt(source: string, offset: number): boolean {
  if (offset === 0) return true;
  const previous = source.charAt(offset - 1);
  return (
    previous === ' ' || previous === '\t' || previous === '\n' || operatorCharacters.has(previous)
  );
}

function readHeredocDelimiter(source: string, offset: number): Heredoc | undefined {
  let index = offset;
  let stripTabs = false;
  if (source[index] === '-') {
    stripTabs = true;
    index += 1;
  }
  while (source[index] === ' ' || source[index] === '\t') index += 1;
  let delimiter = '';
  let quote: string | undefined;
  for (; index < source.length; index += 1) {
    const character = source.charAt(index);
    if (quote) {
      if (character === quote) quote = undefined;
      else delimiter += character;
    } else if (character === "'" || character === '"') {
      quote = character;
    } else if (character === '\\' && index + 1 < source.length) {
      index += 1;
      delimiter += source.charAt(index);
    } else if (
      character === ' ' ||
      character === '\t' ||
      character === '\n' ||
      character === '\r' ||
      operatorCharacters.has(character)
    ) {
      break;
    } else {
      delimiter += character;
    }
  }
  if (quote || !delimiter) return undefined;
  return { delimiter, stripTabs, next: index };
}

function skipHeredocBodies(
  source: string,
  offset: number,
  heredocs: readonly Heredoc[],
):
  | { readonly next: number; readonly unterminated?: undefined }
  | { readonly unterminated: string } {
  let index = offset;
  for (const heredoc of heredocs) {
    for (;;) {
      if (index >= source.length) return { unterminated: heredoc.delimiter };
      const end = lineEnd(source, index);
      let line = source.slice(index, end);
      if (heredoc.stripTabs) line = line.replace(/^\t+/u, '');
      const newline = source.indexOf('\n', index);
      index = newline === -1 ? source.length : newline + 1;
      if (line === heredoc.delimiter) break;
    }
  }
  return { next: index };
}

export function scanShellComments(source: string): LexedScan {
  const starts = lineStarts(source);
  const comments: LexedComment[] = [];
  const base: ShellContext = { kind: 'command', depth: 0 };
  const stack: ShellContext[] = [base];
  const pendingHeredocs: Heredoc[] = [];
  let index = 0;
  if (source.startsWith('#!')) index = lineEnd(source, 0);
  const syntaxError = (offset: number, reason: string): LexedScan => ({
    syntaxError: { ...locate(starts, offset), reason },
  });
  while (index < source.length) {
    const context = stack.at(-1) ?? base;
    const character = source.charAt(index);
    const next = source[index + 1];
    if (context.kind === 'single-quote') {
      if (character === "'") stack.pop();
      index += 1;
      continue;
    }
    if (context.kind === 'ansi-quote') {
      if (character === '\\') index += 2;
      else {
        if (character === "'") stack.pop();
        index += 1;
      }
      continue;
    }
    if (character === '\\') {
      index += 2;
      continue;
    }
    if (character === '$' && next === '(' && source[index + 2] === '(') {
      stack.push({ kind: 'arithmetic', depth: 0 });
      index += 3;
      continue;
    }
    if (character === '$' && next === '(') {
      stack.push({ kind: 'command', depth: 0, closer: ')' });
      index += 2;
      continue;
    }
    if (character === '$' && next === '{') {
      stack.push({ kind: 'parameter' });
      index += 2;
      continue;
    }
    if (character === '`') {
      if (context.kind === 'command' && context.closer === '`') stack.pop();
      else stack.push({ kind: 'command', depth: 0, closer: '`' });
      index += 1;
      continue;
    }
    if (context.kind === 'double-quote') {
      if (character === '"') stack.pop();
      index += 1;
      continue;
    }
    if (character === '"') {
      stack.push({ kind: 'double-quote' });
      index += 1;
      continue;
    }
    if (character === '$' && next === "'") {
      stack.push({ kind: 'ansi-quote' });
      index += 2;
      continue;
    }
    if (character === "'") {
      stack.push({ kind: 'single-quote' });
      index += 1;
      continue;
    }
    if (context.kind === 'parameter') {
      if (character === '}') stack.pop();
      index += 1;
      continue;
    }
    if (context.kind === 'arithmetic') {
      if (character === '(') context.depth += 1;
      else if (character === ')') {
        if (context.depth === 0 && next === ')') {
          stack.pop();
          index += 2;
          continue;
        }
        context.depth -= 1;
      }
      index += 1;
      continue;
    }
    if (character === '#' && startsWordAt(source, index)) {
      const comment = commentSpan(source, starts, index);
      comments.push(comment);
      index = comment.end;
      continue;
    }
    if (character === '(') context.depth += 1;
    else if (character === ')') {
      if (context.depth === 0 && context.closer === ')') {
        stack.pop();
        index += 1;
        continue;
      }
      context.depth -= 1;
    }
    if (character === '<' && next === '<' && source[index + 2] !== '<') {
      const heredoc = readHeredocDelimiter(source, index + 2);
      if (!heredoc) return syntaxError(index, 'the heredoc has no delimiter word');
      pendingHeredocs.push(heredoc);
      index = heredoc.next;
      continue;
    }
    if (character === '<' && next === '<') {
      index += 3;
      continue;
    }
    if (character === '\n' && pendingHeredocs.length) {
      const skipped = skipHeredocBodies(source, index + 1, pendingHeredocs.splice(0));
      if (skipped.unterminated !== undefined)
        return syntaxError(index, `the heredoc ending ${skipped.unterminated} never ends`);
      index = skipped.next;
      continue;
    }
    index += 1;
  }
  const [unstartedHeredoc] = pendingHeredocs;
  if (unstartedHeredoc)
    return syntaxError(
      source.length,
      `the heredoc ending ${unstartedHeredoc.delimiter} never starts`,
    );
  if (stack.length > 1)
    return syntaxError(source.length, `a ${(stack.at(-1) ?? base).kind} span never closes`);
  return { comments };
}

function scanLines(source: string, findInLine: (line: string) => LineMatch): LexedScan {
  const starts = lineStarts(source);
  const comments: LexedComment[] = [];
  for (const start of starts) {
    if (start >= source.length) continue;
    const end = lineEnd(source, start);
    const result = findInLine(source.slice(start, end));
    if (result === undefined) continue;
    if ('syntaxError' in result)
      return { syntaxError: { ...locate(starts, start), reason: result.syntaxError } };
    comments.push(commentSpan(source, starts, start + result.offset, end));
  }
  return { comments };
}

export function scanLineStartHashComments(source: string): LexedScan {
  return scanLines(source, (line) => {
    const offset = line.search(/\S/u);
    return offset !== -1 && line[offset] === '#' ? { offset } : undefined;
  });
}

export function scanAnyHashComments(source: string): LexedScan {
  return scanLines(source, (line) => {
    const offset = line.indexOf('#');
    return offset === -1 ? undefined : { offset };
  });
}

function firstUnquotedMarker(line: string, markers: readonly string[]): LineMatch {
  let quote: string | undefined;
  for (let index = 0; index < line.length; index += 1) {
    const character = line.charAt(index);
    if (quote) {
      if (character === '\\' && quote === '"') index += 1;
      else if (character === quote) quote = undefined;
    } else if (character === '\\') {
      index += 1;
    } else if (character === '"' || character === "'" || character === '`') {
      quote = character;
    } else if (markers.includes(character)) {
      return { offset: index };
    }
  }
  return quote ? { syntaxError: `a ${quote} quoted value never closes on its line` } : undefined;
}

export function scanIniComments(source: string): LexedScan {
  return scanLines(source, (line) => firstUnquotedMarker(line, ['#', ';']));
}

export function scanDotenvComments(source: string): LexedScan {
  return scanLines(source, (line) => firstUnquotedMarker(line, ['#']));
}
