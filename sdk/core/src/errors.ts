const REDACTED_VALUE = '[REDACTED]';
const SENSITIVE_CONTEXT_KEY_EXACT = new Set([
  'privatekey',
  'secretkey',
  'mnemonic',
  'seed',
  'apiprivatekey',
  'apikey',
  'password',
  'secret',
  'token',
  'authorization',
  'auth',
  'credential',
  'credentials',
]);
const SENSITIVE_CONTEXT_KEY_SUBSTRING_TERMS = [
  'apiprivatekey',
  'privatekey',
  'secretkey',
  'apikey',
  'authtoken',
  'accesstoken',
  'refreshtoken',
  'sessiontoken',
  'bearertoken',
  'clientsecret',
  'apisecret',
  'accountnumber',
  'routingnumber',
  'password',
  'passphrase',
  'mnemonic',
  'seedphrase',
  'recoveryphrase',
  'secretphrase',
  'recoverycode',
  'bottoken',
  'relaytoken',
] as const;
const SENSITIVE_CONTEXT_KEY_SUFFIX_TERMS = ['secret', 'credential', 'credentials'] as const;
const PRIVATE_KEY_BLOCK_IN_TEXT_PATTERN =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----(?:[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----|[\s\S]*$)/gi;
const SENSITIVE_VALUE_IN_TEXT_PATTERN =
  /[1-9A-HJ-NP-Za-km-z]{86}[1-9A-HJ-NP-Za-km-z]*|0x[0-9a-fA-F]{64}[0-9a-fA-F]*|(?:(?<![A-Za-z0-9_-])|(?<=%[0-9A-Fa-f]{2})|(?<=\\[a-z]))(?:stendar_(?:credential|agent|automation|mcp)_[A-Za-z0-9_-]{8}[A-Za-z0-9_-]*|[0-9A-HJKMNP-TV-Z]{4}(?:-[0-9A-HJKMNP-TV-Z]{4}){4}\b)|(?:(?<![A-Za-z0-9_-])|(?<=%[0-9A-Fa-f]{2})|(?<=\\[a-z])|(?<=\/bot))[0-9]{5,16}:[A-Za-z0-9_-]{30}[A-Za-z0-9_-]*|(?<=:\/\/)[^\s/?#@:]*:[^\s/?#@]+(?=@)/gi;
const BASELINE_PLAIN_SHAPE_PATTERN =
  /[1-9A-HJ-NP-Za-km-z]{86,88}|0x[0-9a-fA-F]{64}|bearer\s+[A-Za-z0-9._~+/=-]{16}[A-Za-z0-9._~+/=-]*/gi;
const BASELINE_KEY_BEGIN_PATTERN = /-----BEGIN [A-Z ]*PRIVATE KEY-----/gi;
const BASELINE_KEY_END_PATTERN = /-----END [A-Z ]*PRIVATE KEY-----/gi;
const BASELINE_WEB_TOKEN_START_PATTERN = /eyj/gi;
const WEB_TOKEN_RUN_PATTERN = /[A-Za-z0-9_-]*/y;
const BASELINE_ASSIGNMENT_IN_TEXT_PATTERN =
  /(^|[?&;,\s])(api[_-]?private[_-]?key|private[_-]?key|secret[_-]?key|api[_-]?key|authorization|credentials?|mnemonic|password|token|secret|seed|auth)\s*([:=])\s*(?!\/\/)([^\s&;,"']+)/gi;
const ASSIGNMENT_KEY_IN_TEXT_PATTERN =
  /(^|[?&;,\s{([]|(?<=\s):):?(\\*["'`]?)([A-Za-z][A-Za-z0-9_.-]*)\2(?:\s*\])?\s*(=>|(?:\+|\|\||\?\?)?=|:)\s*/g;
const QUOTED_SPACED_KEY_IN_TEXT_PATTERN =
  /(^|[?&;,\s{([])(\\*["'`])([A-Za-z][A-Za-z0-9_.-]*(?:[ \t]+[A-Za-z0-9_.-]+){1,3})\2(?:\s*\])?\s*(=>|(?:\+|\|\||\?\?)?=|:)\s*/g;
const ELEMENT_NAME = '[A-Za-z][A-Za-z0-9_.:-]*';
const ELEMENT_OPEN_TAG_PATTERN = new RegExp(`<(${ELEMENT_NAME})(?:\\s[^<>]*)?(?<!\\/)>`, 'g');
const ELEMENT_CLOSE_TAG_PATTERN = new RegExp(`</(${ELEMENT_NAME})\\s*>`, 'g');
const UNCLOSED_ELEMENT_VALUE_PATTERN = /[A-Za-z0-9_+/=-][^\n<]*/y;
const UNQUOTED_TOKEN_PATTERN = /^[^\s&;,"']+/;
const AUTHORIZATION_SCHEME_PATTERN = /^(?:basic|bearer|digest|negotiate|token)$/i;
const FOLLOWING_TOKEN_PATTERN = /^[ \t]+[^\s&;,"']+/;
const FOLLOWING_WORD_PATTERN = /^(?:[ \t]+|[ \t]*,[ \t]*)[A-Za-z]+(?![^\s&;,"'`}\]])/;
const WORD_LIST_KEY_PATTERN = /mnemonic|seed|phrase/i;
const OPENING_QUOTE_PATTERN = /^\\*["'`]/;
const CONTINUED_STRING_PATTERN = /^[ \t]*\+[ \t]*(?:\r?\n[ \t]*)?(?=\\*["'`])/;
const FOLLOWING_GROUP_PATTERN = /^[ \t]*(?:\{|<|\[(?!REDACTED\]))/;

const normalizeContextKey = (key: string): string => key.replace(/[^a-z0-9]/gi, '').toLowerCase();

const afterLastDot = (key: string): string => key.slice(key.lastIndexOf('.') + 1);
const afterLastSeparator = (key: string): string =>
  key.slice(Math.max(key.lastIndexOf('.'), key.lastIndexOf('_'), key.lastIndexOf('-')) + 1);

export const isSensitiveContextKey = (key: string): boolean => {
  const compactKey = normalizeContextKey(key);
  const lastSegment = normalizeContextKey(afterLastDot(key));
  const lastPart = normalizeContextKey(afterLastSeparator(key));
  if (
    SENSITIVE_CONTEXT_KEY_EXACT.has(compactKey) ||
    SENSITIVE_CONTEXT_KEY_EXACT.has(lastSegment) ||
    SENSITIVE_CONTEXT_KEY_EXACT.has(lastPart)
  ) {
    return true;
  }
  return (
    SENSITIVE_CONTEXT_KEY_SUBSTRING_TERMS.some((term) => compactKey.includes(term)) ||
    SENSITIVE_CONTEXT_KEY_SUFFIX_TERMS.some(
      (term) => compactKey.endsWith(term) || lastSegment.endsWith(term),
    )
  );
};

const quotedValueEnd = (text: string, start: number, quote: string): number => {
  const escapes = quote.length - 1;
  const closing = quote.charAt(escapes);
  for (let index = start + quote.length; index < text.length; index += 1) {
    const character = text.charAt(index);
    if (character === '\n') return index;
    if (character === '\\') {
      let run = 0;
      while (text.charAt(index + run) === '\\') run += 1;
      const after = index + run;
      if (run === escapes && text.charAt(after) === closing) return after + 1;
      index = after;
    } else if (escapes === 0 && character === closing) {
      return index + 1;
    }
  }
  return text.length;
};

const groupEnd = (text: string, start: number): number => {
  if (text.charAt(start) === '<') {
    const closing = text.indexOf('>', start);
    return closing === -1 ? text.length : closing + 1;
  }
  let depth = 0;
  let quote = '';
  for (let index = start; index < text.length; index += 1) {
    const character = text.charAt(index);
    if (quote !== '') {
      if (character === '\\') index += 1;
      else if (character === quote) quote = '';
    } else if (character === '"' || character === "'" || character === '`') {
      quote = character;
    } else if (character === '{' || character === '[') {
      depth += 1;
    } else if (character === '}' || character === ']') {
      depth -= 1;
      if (depth === 0) return index + 1;
    }
  }
  return text.length;
};

const withFollowingGroups = (text: string, end: number): number => {
  let extended = end;
  for (let group = FOLLOWING_GROUP_PATTERN.exec(text.slice(extended)); group !== null; ) {
    extended = groupEnd(text, extended + group[0].length - 1);
    group = FOLLOWING_GROUP_PATTERN.exec(text.slice(extended));
  }
  return extended;
};

const unquotedValueEnd = (text: string, start: number, key: string): number => {
  const token = UNQUOTED_TOKEN_PATTERN.exec(text.slice(start))?.[0] ?? '';
  let end = start + token.length;
  if (AUTHORIZATION_SCHEME_PATTERN.test(token)) {
    end += FOLLOWING_TOKEN_PATTERN.exec(text.slice(end))?.[0].length ?? 0;
  }
  if (WORD_LIST_KEY_PATTERN.test(key)) {
    for (let word = FOLLOWING_WORD_PATTERN.exec(text.slice(end)); word !== null; ) {
      end += word[0].length;
      word = FOLLOWING_WORD_PATTERN.exec(text.slice(end));
    }
  }
  return end;
};

interface AssignedValue {
  readonly end: number;
  readonly opening: string;
  readonly closing: string;
}

const quotedValue = (text: string, start: number, quote: string): AssignedValue => {
  let end = quotedValueEnd(text, start, quote);
  let last = quote;
  for (let joined = CONTINUED_STRING_PATTERN.exec(text.slice(end)); joined !== null; ) {
    const segmentStart = end + joined[0].length;
    last = OPENING_QUOTE_PATTERN.exec(text.slice(segmentStart))?.[0] ?? quote;
    end = quotedValueEnd(text, segmentStart, last);
    joined = CONTINUED_STRING_PATTERN.exec(text.slice(end));
  }
  const closed =
    end - start > quote.length && text.charAt(end - 1) === last.charAt(last.length - 1);
  return { end, opening: quote, closing: closed ? quote : '' };
};

const valueShape = (text: string, start: number, key: string): AssignedValue => {
  const first = text.charAt(start);
  if (first === '{' || first === '[' || first === '<') {
    return { end: withFollowingGroups(text, groupEnd(text, start)), opening: '', closing: '' };
  }
  const quote = OPENING_QUOTE_PATTERN.exec(text.slice(start))?.[0];
  if (quote !== undefined) return quotedValue(text, start, quote);
  if (text.startsWith('//', start)) return { end: start, opening: '', closing: '' };
  return {
    end: withFollowingGroups(text, unquotedValueEnd(text, start, key)),
    opening: '',
    closing: '',
  };
};

const opensPlainQuote = (text: string, start: number): boolean => {
  const quote = OPENING_QUOTE_PATTERN.exec(text.slice(start))?.[0] ?? '';
  return quote.endsWith('"') || quote.endsWith("'");
};

const assignedValue = (text: string, start: number, key: string): AssignedValue => {
  const shaped = valueShape(text, start, key);
  if (opensPlainQuote(text, start) || text.startsWith('//', start)) return shaped;
  const tokenEnd = start + (UNQUOTED_TOKEN_PATTERN.exec(text.slice(start))?.[0].length ?? 0);
  return tokenEnd >= shaped.end && tokenEnd > start
    ? { end: tokenEnd, opening: '', closing: '' }
    : shaped;
};

interface Span {
  readonly start: number;
  readonly end: number;
}

const holdsNoValue = (value: AssignedValue, start: number): boolean =>
  value.end - start <= value.opening.length + value.closing.length;

const LONGEST_PRECEDING_WORD = 40;
const isWordCharacter = (character: string): boolean => /^[A-Za-z0-9]$/.test(character);
const isSpaceCharacter = (character: string): boolean => character === ' ' || character === '\t';

const withPrecedingWord = (text: string, keyStart: number, key: string): string => {
  let wordEnd = keyStart;
  while (wordEnd > 0 && keyStart - wordEnd < LONGEST_PRECEDING_WORD) {
    if (!isSpaceCharacter(text.charAt(wordEnd - 1))) break;
    wordEnd -= 1;
  }
  if (wordEnd === keyStart) return key;
  let wordStart = wordEnd;
  while (wordStart > 0 && wordEnd - wordStart < LONGEST_PRECEDING_WORD) {
    if (!isWordCharacter(text.charAt(wordStart - 1))) break;
    wordStart -= 1;
  }
  return wordStart === wordEnd ? key : `${text.slice(wordStart, wordEnd)} ${key}`;
};

const assignmentSpans =
  (keyPattern: RegExp) =>
  (text: string): readonly Span[] => {
    const pattern = new RegExp(keyPattern.source, 'g');
    const spans: Span[] = [];
    for (let found = pattern.exec(text); found !== null; found = pattern.exec(text)) {
      const separator = found[4] ?? '=';
      const afterSeparator = found.index + found[0].lastIndexOf(separator) + separator.length;
      const namedKey = found[3] ?? '';
      const key =
        isSensitiveContextKey(namedKey) || (found[2] ?? '') !== ''
          ? namedKey
          : withPrecedingWord(text, found.index + found[0].indexOf(namedKey), namedKey);
      if (!isSensitiveContextKey(key)) {
        pattern.lastIndex = separator === ':' ? afterSeparator - 1 : afterSeparator;
        continue;
      }
      let valueStart = found.index + found[0].length;
      let value = assignedValue(text, valueStart, key);
      if (separator === '=>' && holdsNoValue(value, valueStart)) {
        valueStart = afterSeparator - 1;
        value = assignedValue(text, valueStart, key);
      }
      if (holdsNoValue(value, valueStart)) {
        pattern.lastIndex = afterSeparator;
        continue;
      }
      spans.push({
        start: valueStart + value.opening.length,
        end: value.end - value.closing.length,
      });
      pattern.lastIndex = value.end;
    }
    return spans;
  };

const tagsByName = (text: string, pattern: RegExp): ReadonlyMap<string, readonly number[]> => {
  const byName = new Map<string, number[]>();
  for (const found of text.matchAll(new RegExp(pattern.source, 'g'))) {
    const name = found[1] ?? '';
    const positions = byName.get(name);
    if (positions === undefined) byName.set(name, [found.index]);
    else positions.push(found.index);
  }
  return byName;
};

const firstAtOrAfter = (positions: readonly number[], from: number): number | undefined => {
  let low = 0;
  let high = positions.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if ((positions[middle] ?? from) < from) low = middle + 1;
    else high = middle;
  }
  return positions[low];
};

interface ElementTags {
  readonly openings: ReadonlyMap<string, readonly number[]>;
  readonly closings: ReadonlyMap<string, readonly number[]>;
}

const elementValueEnd = (
  text: string,
  name: string,
  valueStart: number,
  tags: ElementTags,
): number => {
  const closing = firstAtOrAfter(tags.closings.get(name) ?? [], valueStart);
  const nextOpening = firstAtOrAfter(tags.openings.get(name) ?? [], valueStart);
  if (closing !== undefined && (nextOpening === undefined || nextOpening > closing)) return closing;
  const unclosed = new RegExp(UNCLOSED_ELEMENT_VALUE_PATTERN.source, 'y');
  unclosed.lastIndex = valueStart;
  return valueStart + (unclosed.exec(text)?.[0].length ?? 0);
};

const sensitiveElementSpans = (text: string): readonly Span[] => {
  const tags = {
    openings: tagsByName(text, ELEMENT_OPEN_TAG_PATTERN),
    closings: tagsByName(text, ELEMENT_CLOSE_TAG_PATTERN),
  };
  const spans: Span[] = [];
  for (const found of text.matchAll(new RegExp(ELEMENT_OPEN_TAG_PATTERN.source, 'g'))) {
    const name = found[1] ?? '';
    if (!isSensitiveContextKey(name.slice(name.lastIndexOf(':') + 1))) continue;
    const start = found.index + found[0].length;
    spans.push({ start, end: elementValueEnd(text, name, start, tags) });
  }
  return spans;
};

const patternSpans =
  (pattern: RegExp) =>
  (text: string): readonly Span[] =>
    Array.from(text.matchAll(new RegExp(pattern.source, pattern.flags)), (found) => ({
      start: found.index,
      end: found.index + found[0].length,
    }));

const firstMatch = (pattern: RegExp, text: string, from: number): RegExpExecArray | null => {
  const search = new RegExp(pattern.source, pattern.flags);
  search.lastIndex = from;
  return search.exec(text);
};

const tokenRunEnd = (text: string, from: number): number => {
  const run = new RegExp(WEB_TOKEN_RUN_PATTERN.source, 'y');
  run.lastIndex = from;
  return from + (run.exec(text)?.[0].length ?? 0);
};

const nextPlainShape = (text: string, from: number): Span | null => {
  const found = firstMatch(BASELINE_PLAIN_SHAPE_PATTERN, text, from);
  return found === null ? null : { start: found.index, end: found.index + found[0].length };
};

type WebTokenRun = { start: number; headerEnd: number; signatureEnd: number | null };

const webTokenFinder = () => {
  let known: WebTokenRun | undefined;
  const runFrom = (text: string, start: number): WebTokenRun => {
    if (known !== undefined && start >= known.start && start < known.headerEnd) return known;
    const headerEnd = tokenRunEnd(text, start);
    const payloadEnd = text.charAt(headerEnd) === '.' ? tokenRunEnd(text, headerEnd + 1) : -1;
    const signatureEnd =
      payloadEnd !== -1 && text.charAt(payloadEnd) === '.' ? tokenRunEnd(text, payloadEnd + 1) : -1;
    known = {
      start,
      headerEnd,
      signatureEnd:
        payloadEnd - headerEnd > 10 && signatureEnd - payloadEnd > 10 ? signatureEnd : null,
    };
    return known;
  };
  return (text: string, from: number): Span | null => {
    const starts = new RegExp(BASELINE_WEB_TOKEN_START_PATTERN.source, 'gi');
    starts.lastIndex = from;
    for (let found = starts.exec(text); found !== null; found = starts.exec(text)) {
      const run = runFrom(text, found.index);
      if (run.headerEnd - found.index >= 13 && run.signatureEnd !== null) {
        return { start: found.index, end: run.signatureEnd };
      }
      starts.lastIndex = run.headerEnd;
    }
    return null;
  };
};

const keyBlockFinder = () => {
  let knownEnd: Span | null | undefined;
  return (text: string, from: number): Span | null => {
    if (knownEnd === null) return null;
    const begin = firstMatch(BASELINE_KEY_BEGIN_PATTERN, text, from);
    if (begin === null) return null;
    const beginEnd = begin.index + begin[0].length;
    if (knownEnd === undefined || knownEnd.start < beginEnd) {
      const end = firstMatch(BASELINE_KEY_END_PATTERN, text, beginEnd);
      knownEnd = end === null ? null : { start: end.index, end: end.index + end[0].length };
    }
    return knownEnd === null ? null : { start: begin.index, end: knownEnd.end };
  };
};

const baselineShapeSpans = (text: string): readonly Span[] => {
  const finders = [nextPlainShape, webTokenFinder(), keyBlockFinder()];
  const pending: (Span | null | undefined)[] = [undefined, undefined, undefined];
  const spans: Span[] = [];
  let resumeAt = 0;
  for (;;) {
    let chosen: Span | null = null;
    finders.forEach((find, index) => {
      const known = pending[index];
      const span =
        known === undefined || (known !== null && known.start < resumeAt)
          ? find(text, resumeAt)
          : known;
      pending[index] = span;
      if (span !== null && (chosen === null || span.start < chosen.start)) chosen = span;
    });
    if (chosen === null) return spans;
    spans.push(chosen);
    resumeAt = (chosen as Span).end;
  }
};

const baselineAssignmentSpans = (text: string): readonly Span[] =>
  Array.from(
    text.matchAll(new RegExp(BASELINE_ASSIGNMENT_IN_TEXT_PATTERN.source, 'gi')),
    (found) => ({
      key: found[2] ?? '',
      value: found[4] ?? '',
      end: found.index + found[0].length,
    }),
  )
    .filter(({ key, value }) => value.length > 0 && isSensitiveContextKey(key))
    .map(({ value, end }) => ({ start: end - value.length, end }));

const mergedSpans = (spans: readonly Span[]): readonly Span[] => {
  const merged: Span[] = [];
  for (const span of [...spans].toSorted((left, right) => left.start - right.start)) {
    const last = merged.at(-1);
    if (last !== undefined && span.start <= last.end) {
      merged[merged.length - 1] = { start: last.start, end: Math.max(last.end, span.end) };
    } else if (span.end > span.start) {
      merged.push(span);
    }
  }
  return merged;
};

interface Rendering {
  readonly text: string;
  readonly toRaw: (span: Span) => Span;
}

const rendered = (raw: string, removed: readonly Span[]): Rendering => {
  const pieces: { readonly at: number; readonly raw: Span; readonly redacted: boolean }[] = [];
  let text = '';
  let rawAt = 0;
  for (const span of removed) {
    if (span.start > rawAt) {
      pieces.push({ at: text.length, raw: { start: rawAt, end: span.start }, redacted: false });
      text += raw.slice(rawAt, span.start);
    }
    pieces.push({ at: text.length, raw: span, redacted: true });
    text += REDACTED_VALUE;
    rawAt = span.end;
  }
  if (rawAt < raw.length) {
    pieces.push({ at: text.length, raw: { start: rawAt, end: raw.length }, redacted: false });
    text += raw.slice(rawAt);
  }
  const pieceAt = (position: number) => {
    let low = 0;
    let high = pieces.length - 1;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if ((pieces[middle]?.at ?? 0) <= position) low = middle;
      else high = middle - 1;
    }
    return pieces[low] ?? { at: 0, raw: { start: 0, end: 0 }, redacted: false };
  };
  const toRaw = ({ start, end }: Span): Span => {
    const first = pieceAt(start);
    const last = pieceAt(end - 1);
    return {
      start: first.redacted ? first.raw.start : first.raw.start + (start - first.at),
      end: last.redacted ? last.raw.end : last.raw.start + (end - last.at),
    };
  };
  return { text, toRaw };
};

const removedBy = (
  raw: string,
  passes: readonly ((text: string) => readonly Span[])[],
): readonly Span[] => {
  let removed: readonly Span[] = [];
  for (const pass of passes) {
    const current = rendered(raw, removed);
    removed = mergedSpans(removed.concat(pass(current.text).map(current.toRaw)));
  }
  return removed;
};

const baselinePasses = [baselineShapeSpans, baselineAssignmentSpans];
const passes = [
  patternSpans(PRIVATE_KEY_BLOCK_IN_TEXT_PATTERN),
  assignmentSpans(ASSIGNMENT_KEY_IN_TEXT_PATTERN),
  assignmentSpans(QUOTED_SPACED_KEY_IN_TEXT_PATTERN),
  sensitiveElementSpans,
  patternSpans(SENSITIVE_VALUE_IN_TEXT_PATTERN),
];

export const sanitizeErrorText = (text: string): string =>
  rendered(text, mergedSpans([...removedBy(text, baselinePasses), ...removedBy(text, passes)]))
    .text;
