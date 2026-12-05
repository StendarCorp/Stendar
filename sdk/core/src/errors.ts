import { scanAttributePrefix, scanUnquotedAttributeEnd } from './element-attributes.js';
import { forwardPositionLookup } from './element-positions.js';
import { scanElementTags, type ElementTags, type ElementTagStart } from './element-tags.js';
import {
  ASSIGNMENT_CHARACTERS,
  keyedValueProbes,
  QUOTE_CHARACTER_SET,
  QUOTE_CHARACTERS,
  REDACTED_VALUE,
  SEPARATOR_CHARACTER_CLASS,
  type KeyedValueProbes,
} from './keyed-value-probes.js';
import { isLineBreak, lineEndLookup, type LineEndLookup } from './line-end.js';
import { openingQuoteContextLookup, type OpeningQuoteContext } from './quote-context.js';
import { quotedValueEndLookup, type QuotedValueEnd } from './quoted-value-end.js';
import { mergeSpans, projectSpans, type RenderedPiece } from './redaction-spans.js';
import { SECRET_FORMS } from './secret-forms.js';
import { appendEndOrderedSpan, forwardSpanCoverage, type Span } from './span-coverage.js';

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
  'tokens',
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
  'apitoken',
  'securitytoken',
  'accesskey',
  'accesssign',
] as const;
const SENSITIVE_CONTEXT_KEY_SUFFIX_TERMS = [
  'secret',
  'credential',
  'credentials',
  'authorization',
  'cookie',
  'cookies',
] as const;
const ENVIRONMENT_SECRET_NAME_PATTERN =
  /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*_(?:TOKEN|KEY|SECRET|PASSWORD|PASSPHRASE|CREDENTIALS?)$/u;
const SECRET_LOCATION_NAME_PATTERN = /(?:[-_](?:fd|file|path)|Fd|File|Path)$/u;
const ENVIRONMENT_PUBLIC_VALUE_NAME_PATTERN = /(?:^|_)(?:PUBLIC|IDEMPOTENCY)_KEY$/u;
const JSON_WEB_KEY_PRIVATE_MEMBERS = new Set(['d', 'p', 'q', 'dp', 'dq', 'qi', 'oth', 'k']);
const KEY_CHARACTER_CLASS = '[A-Za-z0-9_]';
const STRUCTURE_CLOSE_CHARACTERS = String.raw`)\]}`;
const STRUCTURE_CLOSE_ONLY_PATTERN = new RegExp(`^[${STRUCTURE_CLOSE_CHARACTERS}]+$`, 'u');
const QUOTE_CHARACTER_CLASS = `[${QUOTE_CHARACTERS.join('')}]`;
const JSON_WEB_KEY_IN_TEXT_PATTERN = new RegExp(
  String.raw`(?<!${KEY_CHARACTER_CLASS}|-)kty\\*${QUOTE_CHARACTER_CLASS}?\s*[:=]`,
  'gu',
);
const { privateKey: PRIVATE_KEY_BLOCK_IN_TEXT_PATTERN, ...TOKEN_SECRET_FORMS } = SECRET_FORMS;
const SHAPES_SHARED_WITH_PUBLIC_VALUES = [
  '[1-9A-HJ-NP-Za-km-z]{86}[1-9A-HJ-NP-Za-km-z]*',
  '0x[0-9a-fA-F]{64}[0-9a-fA-F]*',
];
const URL_PASSWORD_IN_TEXT = String.raw`(?<=:\/\/)[^\s/?#@:]*:[^\s/?#@]+(?=@)`;
const SENSITIVE_VALUE_IN_TEXT_PATTERN = new RegExp(
  [
    ...SHAPES_SHARED_WITH_PUBLIC_VALUES,
    ...Object.values(TOKEN_SECRET_FORMS).map((form) => form.source),
    URL_PASSWORD_IN_TEXT,
  ].join('|'),
  'gi',
);
const BASELINE_PLAIN_SHAPE_PATTERN =
  /[1-9A-HJ-NP-Za-km-z]{86,88}|0x[0-9a-fA-F]{64}|bearer\s+[A-Za-z0-9._~+/=-]{16}[A-Za-z0-9._~+/=-]*/gi;
const BASELINE_WEB_TOKEN_START_PATTERN = /eyj/gi;
const WEB_TOKEN_RUN_PATTERN = /[A-Za-z0-9_-]*/y;
const BASELINE_ASSIGNMENT_IN_TEXT_PATTERN = new RegExp(
  String.raw`(?<!${KEY_CHARACTER_CLASS})(api[_-]?private[_-]?key|private[_-]?key|secret[_-]?key|api[_-]?key|authorization|credentials?|mnemonic|password|token|secret|seed|auth)\s*((?![:=]>)[:=])\s*(?!\/\/(?:\s|$))(?![${STRUCTURE_CLOSE_CHARACTERS}]+(?:[\s&;,"']|$))([^\s&;,"']+)`,
  'giu',
);
const KEY_RUN = '[A-Za-z][A-Za-z0-9_.-]*';
const KEY_LEAD = '[_$0-9.-]*';
const KEY_RUN_START = String.raw`(?:(?<![A-Za-z0-9_.$-])|(?<=\$)(?=[_0-9.-]*[A-Za-z])|(?=[\\${QUOTE_CHARACTERS.join('')}]))(?!(?<=\\)\\)`;
const ASSIGNMENT_OPERATOR = String.raw`(=>|(?:\+|\|\||\?\?)?=|[:=\uff1a])`;
const ASSIGNMENT_KEY_IN_TEXT_PATTERN = new RegExp(
  String.raw`${KEY_RUN_START}(?:(\\*${QUOTE_CHARACTER_CLASS})${KEY_LEAD}(${KEY_RUN})\1|${KEY_LEAD}(${KEY_RUN})(?:\\*${QUOTE_CHARACTER_CLASS})?)(?:\s*\])?[\s\p{Cf}]*${ASSIGNMENT_OPERATOR}\s*`,
  'gu',
);
const QUOTED_SPACED_KEY_IN_TEXT_PATTERN = new RegExp(
  String.raw`(?!(?<=\\)\\)(\\*${QUOTE_CHARACTER_CLASS})([A-Za-z][A-Za-z0-9_.-]*(?:${SEPARATOR_CHARACTER_CLASS}+[A-Za-z0-9_.-]+){1,3})\1(?:\s*\])?[\s\p{Cf}]*${ASSIGNMENT_OPERATOR}\s*`,
  'gu',
);
const UNCLOSED_ELEMENT_VALUE_PATTERN = /[A-Za-z0-9_+/=-][^\n<]*/y;
const ATTRIBUTE_NAMING_KEY_PATTERN = /^(?:key|name)$/i;
const NESTED_TAG_PASSES = 3;
const CALL_ARGUMENT = String.raw`:?(?:[@$]{0,2}[A-Za-z_][A-Za-z0-9_]*(?:(?:\.|::)[A-Za-z_][A-Za-z0-9_]*)*[?!]?|[0-9]+|"[^"\r\n]*"|'[^'\r\n]*')`;
const SECRET_CALL_PAIR_PATTERN = new RegExp(
  String.raw`${KEY_RUN_START}${KEY_LEAD}(${KEY_RUN})[?!]?(?:${SEPARATOR_CHARACTER_CLASS}*\(\s*|${SEPARATOR_CHARACTER_CLASS}+)(?:\{\s*)?(?:${CALL_ARGUMENT}\s*,\s*){0,8}${CALL_ARGUMENT}\s*=>\s*`,
  'gu',
);
const DESCRIPTIVE_ATTRIBUTE_NAMES: ReadonlySet<string> = new Set([
  'encoding',
  'type',
  'xml:lang',
  'xml:space',
]);
const HEADER_PAIR_SOURCE = String.raw`(?!(?<=\\)\\)(\\*${QUOTE_CHARACTER_CLASS})([A-Za-z][A-Za-z0-9_]*(?:-[A-Za-z0-9_]+)+|cookie|authorization)\1${SEPARATOR_CHARACTER_CLASS}*,\s*(?=\\*${QUOTE_CHARACTER_CLASS})`;
const HEADER_PAIR_IN_TEXT_PATTERN = new RegExp(HEADER_PAIR_SOURCE, 'giu');
const KEY_AT_PATTERN = new RegExp(
  String.raw`\\*${QUOTE_CHARACTER_CLASS}?${KEY_LEAD}(${KEY_RUN})(?:\\*${QUOTE_CHARACTER_CLASS})?[\s\p{Cf}]*(?:=>|[:=\uff1a])`,
  'uy',
);
const COMMAND_LINE_FLAG_SOURCE = String.raw`(?<![A-Za-z0-9_-])[_0-9]*--?([A-Za-z][A-Za-z0-9_-]*)(?:=|${SEPARATOR_CHARACTER_CLASS}+|\\*${QUOTE_CHARACTER_CLASS}${SEPARATOR_CHARACTER_CLASS}*,${SEPARATOR_CHARACTER_CLASS}*(?:\r?\n${SEPARATOR_CHARACTER_CLASS}*)?)`;
const FLAG_AT_PATTERN = new RegExp(COMMAND_LINE_FLAG_SOURCE, 'uy');
const COMMAND_LINE_FLAG_IN_TEXT_PATTERN = new RegExp(COMMAND_LINE_FLAG_SOURCE, 'gu');
const USAGE_PLACEHOLDER_PATTERN = /^<[a-z][a-z-]*>$/u;
const AUTHORIZATION_SCHEME_PATTERN = /^(?:basic|bearer|digest|negotiate|token)$/i;
const AUTHORIZATION_SCHEME_AT_PATTERN = /(?:basic|bearer|digest|negotiate|token)(?![^\s&;,"'])/iy;
const FOLLOWING_TOKEN_PATTERN = new RegExp(
  String.raw`^${SEPARATOR_CHARACTER_CLASS}+[^\s&;,"']+`,
  'u',
);
const FOLLOWING_WORD_PATTERN = new RegExp(
  String.raw`^(?:${SEPARATOR_CHARACTER_CLASS}+|${SEPARATOR_CHARACTER_CLASS}*,${SEPARATOR_CHARACTER_CLASS}*)(?:\p{N}+[.)]?${SEPARATOR_CHARACTER_CLASS}+)?([\p{L}\p{M}\p{N}.-]+)(?![^\s&;,"'${'`'}}\]])`,
  'u',
);
const KEY_LEAD_PATTERN = new RegExp(`^${KEY_LEAD}`, 'u');
const ASSIGNMENT_AHEAD_PATTERN = /^[\s\p{Cf}]*(?:=>|[:=\uff1a])/u;
const LIST_MARKER_PATTERN = /^(?:\p{N}+[.)]|[\p{Pd}*\u2022\u00b7#]+)$/u;
const BARE_NUMBER_PATTERN = /^\p{N}+$/u;
const FIRST_LISTED_WORD_PATTERN = /^(?:\p{N}+[.)])?[\p{L}\p{M}]+(?:-[\p{L}\p{M}]+)*$/u;
const NUMBERED_LIST_KEY_PATTERN = /mnemonic|phrase/i;
const LONGEST_WORD_LIST = 33;
const WORD_LIST_KEY_PATTERN = /mnemonic|seed|phrase/i;
const HEADER_LINE_KEY_PATTERN = /(?:^|[.-])(?:set-)?cookie$/i;
const COOKIE_KEY_PATTERN = /cookies?$/i;
const QUOTE_AT_PATTERN = new RegExp(String.raw`\\*${QUOTE_CHARACTER_CLASS}`, 'uy');
const COMMENT_START_PATTERN = /^\/\/(?:\s|$)/u;
const ASSIGNMENT_CHARACTER_PATTERN = /[:=\uff1a]/u;
const KEY_SPACING_PATTERN = /[\s\p{Cf}]/u;
const QUOTE_OR_BACKSLASH_PATTERN = new RegExp(String.raw`[\\${QUOTE_CHARACTERS.join('')}]`, 'u');
const KEY_RUN_CHARACTER_PATTERN = /[A-Za-z0-9_.$-]/u;
const VALUE_TAIL_AFTER_OPERATOR_PATTERN = new RegExp(
  String.raw`[\s\\${QUOTE_CHARACTERS.join('')}]`,
  'u',
);
const HOLDER_LOOK_BACK_PATTERN = new RegExp(String.raw`${SEPARATOR_CHARACTER_CLASS}|-`, 'u');
const NOTHING_AFTER_HOLDER_PATTERN = new RegExp(
  String.raw`(?=[\r\n,;${STRUCTURE_CLOSE_CHARACTERS}]|$)`,
  'uy',
);
const HEADER_VALUE_CLOSE_PATTERN = new RegExp(
  String.raw`(?:[,${STRUCTURE_CLOSE_CHARACTERS}]|\r|\n|$)`,
  'uy',
);

const normalizeContextKey = (key: string): string => key.replace(/[^a-z0-9]/gi, '').toLowerCase();

const COUNTED_KEY_PARTS: ReadonlySet<string> = new Set(['tokens']);
const KEY_PART_SEPARATOR_PATTERN = new RegExp(String.raw`[._-]|${SEPARATOR_CHARACTER_CLASS}`, 'u');
const SPACED_NAME_SEPARATOR_PATTERN = new RegExp(`${SEPARATOR_CHARACTER_CLASS}+`, 'u');
const SECRET_NAME_TERMS: ReadonlySet<string> = new Set([
  ...SENSITIVE_CONTEXT_KEY_EXACT,
  ...SENSITIVE_CONTEXT_KEY_SUBSTRING_TERMS,
]);

const afterLastSeparator = (key: string): string => {
  let index = key.length;
  while (index > 0 && !KEY_PART_SEPARATOR_PATTERN.test(key.charAt(index - 1))) index -= 1;
  return key.slice(index);
};

const isSecretWord = (word: string): boolean => {
  const compact = normalizeContextKey(word);
  return SENSITIVE_CONTEXT_KEY_EXACT.has(compact) && !COUNTED_KEY_PARTS.has(compact);
};

const isSpacedSecretName = (name: string): boolean => {
  const words = name.split(SPACED_NAME_SEPARATOR_PATTERN);
  return (
    isSecretWord(words.at(-1) ?? '') ||
    SECRET_NAME_TERMS.has(normalizeContextKey(words.slice(-2).join('')))
  );
};

export type ContextKeyHolder = 'plain' | 'json-web-key';

export const isSensitiveContextKey = (key: string, holder: ContextKeyHolder = 'plain'): boolean => {
  if (holder === 'json-web-key' && JSON_WEB_KEY_PRIVATE_MEMBERS.has(key)) return true;
  const rawLastSegment = key.slice(key.lastIndexOf('.') + 1);
  if (SECRET_LOCATION_NAME_PATTERN.test(rawLastSegment)) return false;
  const compactKey = normalizeContextKey(key);
  const lastSegment = normalizeContextKey(rawLastSegment);
  const lastPart = normalizeContextKey(afterLastSeparator(key));
  if (
    SENSITIVE_CONTEXT_KEY_EXACT.has(compactKey) ||
    SENSITIVE_CONTEXT_KEY_EXACT.has(lastSegment) ||
    isSecretWord(lastPart) ||
    (ENVIRONMENT_SECRET_NAME_PATTERN.test(rawLastSegment) &&
      !ENVIRONMENT_PUBLIC_VALUE_NAME_PATTERN.test(rawLastSegment))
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
    } else if (QUOTE_CHARACTER_SET.has(character)) {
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

const withFollowingGroups = ({ text, probes }: KeyedSource, end: number): number => {
  let extended = end;
  for (let group = probes.followingGroupAt(extended); group !== undefined; ) {
    extended = groupEnd(text, group);
    group = probes.followingGroupAt(extended);
  }
  return extended;
};

const matchesAt = (sticky: RegExp, text: string, index: number): boolean => {
  sticky.lastIndex = index;
  return sticky.test(text);
};

interface KeyedSource {
  readonly text: string;
  readonly probes: KeyedValueProbes;
  readonly quotedEndAt: QuotedValueEnd;
  readonly quoteContextAt: OpeningQuoteContext;
  readonly lineEndAt: LineEndLookup;
}

const holderQuoteBefore = ({ text, quoteContextAt }: KeyedSource, keyStart: number): string => {
  let index = keyStart;
  while (index > 0 && HOLDER_LOOK_BACK_PATTERN.test(text.charAt(index - 1))) index -= 1;
  const quote = text.charAt(index - 1);
  if (!QUOTE_CHARACTER_SET.has(quote) || text.charAt(index - 2) === '\\') return '';
  return quoteContextAt(index - 1) ? quote : '';
};

const quotedHeaderValueEnd = (
  { text, probes }: KeyedSource,
  start: number,
  quote: string,
): number => {
  for (let index = start; index < text.length; index += 1) {
    const character = text.charAt(index);
    if (isLineBreak(character)) return index;
    if (character === '\\' && !isLineBreak(text.charAt(index + 1))) index += 1;
    else if (
      character === quote &&
      matchesAt(HEADER_VALUE_CLOSE_PATTERN, text, probes.afterHorizontalSpace(index + 1))
    ) {
      return index;
    }
  }
  return text.length;
};

interface KeyedValue {
  readonly keyStart: number;
  readonly start: number;
  readonly key: string;
}

const insideHolder = (text: string, start: number, end: number, quote: string): number => {
  if (quote === '') return end;
  for (let index = start; index < end; index += 1) {
    const character = text.charAt(index);
    if (character === '\\') index += 1;
    else if (character === quote) return index;
  }
  return end;
};

const GROUP_OPENINGS: ReadonlySet<string> = new Set(['[', '{']);

const TOKEN_END_CHARACTERS: ReadonlySet<string> = new Set(['&', ';', ',', '"', "'"]);
const WHITESPACE_PATTERN = /\s/u;

interface UnquotedToken {
  readonly token: string;
  readonly innerKeyStart: number;
}

const unquotedToken = (text: string, start: number): UnquotedToken => {
  for (let index = start; index < text.length; index += 1) {
    const character = text.charAt(index);
    if (TOKEN_END_CHARACTERS.has(character) || WHITESPACE_PATTERN.test(character)) {
      return { token: text.slice(start, index), innerKeyStart: -1 };
    }
    const groupOpening = GROUP_OPENINGS.has(character);
    if (groupOpening || character === '(') {
      const innerKeyEnd = sensitiveKeyEnd(text, index + 1, 'plain');
      if (innerKeyEnd > index + 1) {
        return groupOpening
          ? { token: text.slice(start, index), innerKeyStart: -1 }
          : { token: text.slice(start, innerKeyEnd), innerKeyStart: index + 1 };
      }
    }
  }
  return { token: text.slice(start), innerKeyStart: -1 };
};

interface KeyedValueStart extends KeyedValue {
  readonly quote: string;
  readonly token: string;
}

const unquotedValueEnd = (
  source: KeyedSource,
  { keyStart, start, key, token }: KeyedValueStart,
): number => {
  const { text } = source;
  const quote = holderQuoteBefore(source, keyStart);
  if (HEADER_LINE_KEY_PATTERN.test(key) || (COOKIE_KEY_PATTERN.test(key) && token.includes('='))) {
    return quote === '' ? source.lineEndAt(start) : quotedHeaderValueEnd(source, start, quote);
  }
  let end = start + token.length;
  if (AUTHORIZATION_SCHEME_PATTERN.test(token)) {
    end += FOLLOWING_TOKEN_PATTERN.exec(text.slice(end))?.[0].length ?? 0;
  }
  const marker =
    LIST_MARKER_PATTERN.test(token) ||
    (BARE_NUMBER_PATTERN.test(token) && NUMBERED_LIST_KEY_PATTERN.test(key));
  if (WORD_LIST_KEY_PATTERN.test(key) && (marker || FIRST_LISTED_WORD_PATTERN.test(token))) {
    for (let listed = marker ? 0 : 1; listed < LONGEST_WORD_LIST; listed += 1) {
      const word = FOLLOWING_WORD_PATTERN.exec(text.slice(end));
      if (word === null) break;
      const after = end + word[0].length;
      const assigns = ASSIGNMENT_AHEAD_PATTERN.test(text.slice(after));
      const named = (word[1] ?? '').replace(KEY_LEAD_PATTERN, '');
      if (
        assigns &&
        (isSensitiveContextKey(named) || isSensitiveContextKey(named, 'json-web-key'))
      ) {
        break;
      }
      end = after;
    }
  }
  return insideHolder(text, start, end, quote);
};

interface AssignedValue {
  readonly end: number;
  readonly opening: string;
  readonly closing: string;
  readonly joinedKeyStart?: number;
}

const quotedValue = (
  { text, probes, quotedEndAt }: KeyedSource,
  start: number,
  quote: string,
): AssignedValue => {
  let end = quotedEndAt(start, quote);
  let last = quote;
  let joinedKeyStart = text.length;
  for (let segmentStart = probes.continuedQuoteAt(end); segmentStart !== undefined; ) {
    const segmentQuote = probes.openingQuoteAt(segmentStart) || quote;
    const segmentEnd = quotedEndAt(segmentStart, segmentQuote);
    last = segmentQuote;
    end = segmentEnd;
    if (ASSIGNMENT_AHEAD_PATTERN.test(text.slice(segmentEnd))) {
      joinedKeyStart = segmentStart;
      break;
    }
    segmentStart = probes.continuedQuoteAt(end);
  }
  const closed =
    end - start > quote.length && text.charAt(end - 1) === last.charAt(last.length - 1);
  return { end, opening: quote, closing: closed ? quote : '', joinedKeyStart };
};

const startsComment = (text: string, start: number): boolean =>
  COMMENT_START_PATTERN.test(text.slice(start, start + 3));

const valueShape = (source: KeyedSource, found: KeyedValueStart): AssignedValue => {
  const { text } = source;
  const { start, quote } = found;
  const first = text.charAt(start);
  if (first === '{' || first === '[' || first === '<') {
    return { end: withFollowingGroups(source, groupEnd(text, start)), opening: '', closing: '' };
  }
  if (quote !== '') return quotedValue(source, start, quote);
  if (startsComment(text, start)) return { end: start, opening: '', closing: '' };
  return {
    end: withFollowingGroups(source, unquotedValueEnd(source, found)),
    opening: '',
    closing: '',
  };
};

const assignedValue = (source: KeyedSource, found: KeyedValueStart): AssignedValue => {
  const { text } = source;
  const { start, quote, token } = found;
  const placeholder =
    USAGE_PLACEHOLDER_PATTERN.test(token) &&
    source.probes.followingGroupAt(start + token.length) === undefined;
  if (STRUCTURE_CLOSE_ONLY_PATTERN.test(token) || placeholder) {
    return { end: start, opening: '', closing: '' };
  }
  const shaped = valueShape(source, found);
  if (quote.endsWith('"') || quote.endsWith("'") || startsComment(text, start)) return shaped;
  const tokenEnd = start + token.length;
  return tokenEnd >= shaped.end && tokenEnd > start
    ? { end: tokenEnd, opening: '', closing: '' }
    : shaped;
};

const holdsNoValue = (value: AssignedValue, start: number): boolean =>
  value.end - start <= value.opening.length + value.closing.length;

const jsonWebKeyObjects = (text: string): readonly Span[] => {
  const keyMembers = Array.from(
    text.matchAll(JSON_WEB_KEY_IN_TEXT_PATTERN),
    (found) => found.index,
  );
  const objects: Span[] = [];
  const opened: { readonly start: number; holdsKey: boolean }[] = [];
  let quote = '';
  let member = 0;
  if (keyMembers.length === 0) return objects;
  for (let index = 0; index < text.length; index += 1) {
    for (; (keyMembers[member] ?? text.length) <= index; member += 1) {
      const holder = opened.at(-1);
      if (holder === undefined) return [{ start: 0, end: text.length }];
      holder.holdsKey = true;
    }
    const character = text.charAt(index);
    if (quote !== '') {
      if (character === '\\') index += 1;
      else if (character === quote) quote = '';
    } else if (QUOTE_CHARACTER_SET.has(character)) {
      quote = character;
    } else if (character === '{') {
      opened.push({ start: index, holdsKey: false });
    } else if (character === '}') {
      const closed = opened.pop();
      if (closed?.holdsKey === true) {
        appendEndOrderedSpan(objects, { start: closed.start, end: index + 1 });
      }
    }
  }
  for (const left of opened) {
    if (left.holdsKey) appendEndOrderedSpan(objects, { start: left.start, end: text.length });
  }
  return objects;
};

const keyHolderAt = (text: string): ((index: number) => ContextKeyHolder) => {
  const covers = forwardSpanCoverage(jsonWebKeyObjects(text));
  return (index) => (covers(index) ? 'json-web-key' : 'plain');
};

interface KeyedValueMatch {
  readonly key: string;
  readonly keyStart: number;
  readonly holder: ContextKeyHolder;
  readonly valueStart: number;
  readonly resumeAt: number;
  readonly holderClosed: boolean;
}

const trailingKeyStart = (text: string, start: number, value: AssignedValue): number => {
  const contentStart = start + value.opening.length;
  let contentEnd = value.end - value.closing.length;
  while (
    contentEnd > contentStart &&
    VALUE_TAIL_AFTER_OPERATOR_PATTERN.test(text.charAt(contentEnd - 1))
  ) {
    contentEnd -= 1;
  }
  const last = text.charAt(contentEnd - 1);
  const arrow = last === '>' && text.charAt(contentEnd - 2) === '=';
  if (contentEnd <= contentStart || (!arrow && !ASSIGNMENT_CHARACTERS.has(last))) {
    return value.end;
  }
  let index = contentEnd - (arrow ? 2 : 1);
  const walkBack = (pattern: RegExp): void => {
    while (index > contentStart && pattern.test(text.charAt(index - 1))) index -= 1;
  };
  walkBack(ASSIGNMENT_CHARACTER_PATTERN);
  walkBack(KEY_SPACING_PATTERN);
  walkBack(QUOTE_OR_BACKSLASH_PATTERN);
  const keyEnd = index;
  walkBack(KEY_RUN_CHARACTER_PATTERN);
  if (index === keyEnd) return value.end;
  walkBack(QUOTE_OR_BACKSLASH_PATTERN);
  return index;
};

const innerKeyResume = (
  text: string,
  start: number,
  value: AssignedValue,
  { token, innerKeyStart }: UnquotedToken,
): number => {
  if (value.opening !== '') return text.length;
  return innerKeyStart >= 0 && value.end <= start + token.length ? innerKeyStart : text.length;
};

const credentialStart = (text: string, start: number, valueEnd: number): number => {
  const scheme = stickyMatch(AUTHORIZATION_SCHEME_AT_PATTERN, text, start)?.[0] ?? '';
  if (scheme === '') return text.length;
  const following = FOLLOWING_TOKEN_PATTERN.exec(text.slice(start + scheme.length))?.[0] ?? '';
  const credentialEnd = start + scheme.length + following.length;
  if (valueEnd > credentialEnd) return text.length;
  return credentialEnd - following.trimStart().length;
};

const stickyMatch = (sticky: RegExp, text: string, index: number): RegExpExecArray | null => {
  sticky.lastIndex = index;
  return sticky.exec(text);
};

const sensitiveKeyEnd = (text: string, start: number, holder: ContextKeyHolder): number => {
  const flag = stickyMatch(FLAG_AT_PATTERN, text, start);
  if (flag !== null && isSensitiveContextKey(flag[1] ?? '')) return start + flag[0].length;
  const key = stickyMatch(KEY_AT_PATTERN, text, start);
  if (key !== null && isSensitiveContextKey(key[1] ?? '', holder)) return start + key[0].length;
  return -1;
};

interface KeyedSpan {
  readonly span: Span;
  readonly resumeAt: number;
}

const holderOpeningBefore = ({ text, quoteContextAt }: KeyedSource, keyStart: number): string => {
  let index = keyStart;
  while (index > 0 && HOLDER_LOOK_BACK_PATTERN.test(text.charAt(index - 1))) index -= 1;
  if (!QUOTE_CHARACTER_SET.has(text.charAt(index - 1))) return '';
  let opening = index - 1;
  while (opening > 0 && text.charAt(opening - 1) === '\\') opening -= 1;
  return quoteContextAt(opening) ? text.slice(opening, index) : '';
};

interface KeyedValueContext {
  readonly holder: ContextKeyHolder;
  readonly holderOpening: string;
  readonly redactedUpTo: number;
}

const keyedValue = (
  source: KeyedSource,
  found: KeyedValue,
  { holder, holderOpening, redactedUpTo }: KeyedValueContext,
): KeyedSpan | null => {
  const { text } = source;
  const { start } = found;
  const quote = source.probes.openingQuoteAt(start);
  if (quote !== '' && quote === holderOpening) {
    const closed = start + quote.length;
    const next = source.probes.afterHorizontalSpace(closed);
    if (matchesAt(NOTHING_AFTER_HOLDER_PATTERN, text, next)) return null;
    if (next > closed) {
      return keyedValue(
        source,
        { ...found, start: next },
        { holder, holderOpening: '', redactedUpTo },
      );
    }
  }
  const contentStart = start + quote.length;
  const innerKeyEnd = sensitiveKeyEnd(text, contentStart, holder);
  if (innerKeyEnd > contentStart) {
    if (quote === '' || contentStart <= redactedUpTo) {
      return { span: { start: contentStart, end: innerKeyEnd }, resumeAt: start };
    }
    const quoted = quotedValue(source, start, quote);
    return {
      span: { start: contentStart, end: quoted.end - quoted.closing.length },
      resumeAt: start,
    };
  }
  const unquoted = unquotedToken(text, start);
  const value = assignedValue(source, { ...found, quote, token: unquoted.token });
  if (holdsNoValue(value, start)) return null;
  return {
    span: { start: start + value.opening.length, end: value.end - value.closing.length },
    resumeAt: Math.min(
      trailingKeyStart(text, start, value),
      credentialStart(text, start, value.end),
      innerKeyResume(text, start, value, unquoted),
      value.joinedKeyStart ?? text.length,
    ),
  };
};

const keyedValueSpans = (
  source: KeyedSource,
  search: RegExp,
  matchOf: (found: RegExpExecArray) => KeyedValueMatch,
): readonly Span[] => {
  const { text } = source;
  search.lastIndex = 0;
  const spans: Span[] = [];
  let redactedUpTo = 0;
  for (let found = search.exec(text); found !== null; found = search.exec(text)) {
    const { key, keyStart, holder, valueStart, resumeAt, holderClosed } = matchOf(found);
    search.lastIndex = resumeAt;
    if (!isSensitiveContextKey(key, holder)) continue;
    const value = keyedValue(
      source,
      { keyStart, start: source.probes.operatorTailEnd(valueStart), key },
      {
        holder,
        holderOpening: holderClosed ? '' : holderOpeningBefore(source, keyStart),
        redactedUpTo,
      },
    );
    if (value === null) continue;
    spans.push(value.span);
    redactedUpTo = Math.max(redactedUpTo, value.span.end);
    search.lastIndex = value.resumeAt;
  }
  return spans;
};

const LONGEST_PRECEDING_WORD = 40;
const isWordCharacter = (character: string): boolean => /^[A-Za-z0-9]$/.test(character);
const SPACE_CHARACTER_PATTERN = new RegExp(SEPARATOR_CHARACTER_CLASS, 'u');

const withPrecedingWord = (text: string, keyStart: number, key: string): string => {
  if (isSensitiveContextKey(key)) return key;
  let wordEnd = keyStart;
  while (wordEnd > 0 && keyStart - wordEnd < LONGEST_PRECEDING_WORD) {
    if (!SPACE_CHARACTER_PATTERN.test(text.charAt(wordEnd - 1))) break;
    wordEnd -= 1;
  }
  if (wordEnd === keyStart) return key;
  let wordStart = wordEnd;
  while (wordStart > 0 && wordEnd - wordStart < LONGEST_PRECEDING_WORD) {
    if (!isWordCharacter(text.charAt(wordStart - 1))) break;
    wordStart -= 1;
  }
  const joined = `${text.slice(wordStart, wordEnd)} ${key}`;
  return wordStart < wordEnd && isSpacedSecretName(joined) ? joined : key;
};

const sensitiveAssignmentSpans = (source: KeyedSource): readonly Span[] => {
  const { text } = source;
  const holderAt = keyHolderAt(text);
  return keyedValueSpans(source, ASSIGNMENT_KEY_IN_TEXT_PATTERN, (found) => {
    const separator = found[4] ?? '=';
    const afterSeparator = found.index + found[0].lastIndexOf(separator) + separator.length;
    const valueStart = found.index + found[0].length;
    return {
      key: found[2] ?? withPrecedingWord(text, found.index, found[3] ?? ''),
      keyStart: found.index,
      holder: holderAt(found.index),
      valueStart,
      resumeAt: afterSeparator,
      holderClosed: false,
    };
  });
};

const sensitiveQuotedSpacedKeySpans = (source: KeyedSource): readonly Span[] =>
  keyedValueSpans(source, QUOTED_SPACED_KEY_IN_TEXT_PATTERN, (found) => {
    const separator = found[3] ?? '=';
    const name = found[2] ?? '';
    return {
      key: isSpacedSecretName(name) ? name : '',
      keyStart: found.index,
      holder: 'plain',
      valueStart: found.index + found[0].length,
      resumeAt: found.index + found[0].lastIndexOf(separator) + separator.length,
      holderClosed: false,
    };
  });

type ElementValueEnd = (name: string, valueStart: number) => number;

const elementValueEnds = (text: string, tags: ElementTags): ElementValueEnd => {
  const nextClosingAtOrAfter = forwardPositionLookup(tags.closings);
  const nextOpeningAtOrAfter = forwardPositionLookup(tags.openings);
  const unclosed = new RegExp(UNCLOSED_ELEMENT_VALUE_PATTERN.source, 'y');
  return (name, valueStart) => {
    const closing = nextClosingAtOrAfter(name, valueStart);
    if (closing !== undefined) {
      const opening = nextOpeningAtOrAfter(name, valueStart);
      if (opening === undefined || opening > closing) return closing;
    }
    return valueStart + (stickyMatch(unclosed, text, valueStart)?.[0].length ?? 0);
  };
};

const withoutPrefix = (name: string): string => name.slice(name.lastIndexOf(':') + 1);

const namesSecretElement = (name: string): boolean => isSensitiveContextKey(withoutPrefix(name));

const sensitiveElementSpans = (text: string, tags: ElementTags): readonly Span[] => {
  const spans: Span[] = [];
  const endOfValue = elementValueEnds(text, tags);
  for (const { name, start, end } of tags.completeOpenings) {
    if (!namesSecretElement(name) && !tagNamesSecret(text.slice(start, end), name)) continue;
    spans.push({ start: end, end: endOfValue(name, end) });
  }
  return spans;
};

interface ElementAttribute {
  readonly name: string;
  readonly value: Span;
}

interface AttributeValue {
  readonly value: Span;
  readonly end: number;
  readonly closed: boolean;
}

const attributeValueAt = (
  text: string,
  start: number,
  quotedEndAt: QuotedValueEnd,
): AttributeValue => {
  const quote = stickyMatch(QUOTE_AT_PATTERN, text, start)?.[0];
  if (quote !== undefined) {
    const end = quotedEndAt(start, quote);
    const closed = end - start > quote.length && text.charAt(end - 1) === quote.at(-1);
    return {
      value: { start: start + quote.length, end: closed ? end - quote.length : end },
      end,
      closed,
    };
  }
  const end = scanUnquotedAttributeEnd(text, start);
  return { value: { start, end }, end, closed: true };
};

const elementAttributes = (
  text: string,
  start: number,
  quotedEndAt: QuotedValueEnd,
): { attributes: readonly ElementAttribute[]; end: number } => {
  const attributes: ElementAttribute[] = [];
  let index = start;
  for (
    let prefix = scanAttributePrefix(text, index);
    prefix.end > index;
    prefix = scanAttributePrefix(text, index)
  ) {
    index = prefix.end;
    if (prefix.assignedName === undefined) continue;
    const assigned = attributeValueAt(text, index, quotedEndAt);
    attributes.push({ name: prefix.assignedName, value: assigned.value });
    index = Math.max(assigned.end, index);
    if (!assigned.closed) break;
  }
  return { attributes, end: index };
};

const namesSecret = ({ name, value }: ElementAttribute, text: string): boolean =>
  ATTRIBUTE_NAMING_KEY_PATTERN.test(withoutPrefix(name)) &&
  isSensitiveContextKey(text.slice(value.start, value.end));

const tagNamesSecret = (tag: string, name: string): boolean =>
  elementAttributes(tag, name.length + 1, quotedValueEndLookup(tag)).attributes.some((attribute) =>
    namesSecret(attribute, tag),
  );

const secretTagSpans = (
  { text, quotedEndAt }: KeyedSource,
  { name, nameEnd }: ElementTagStart,
  endOfValue: ElementValueEnd,
): { readonly spans: readonly Span[]; readonly end: number } => {
  const { attributes, end } = elementAttributes(text, nameEnd, quotedEndAt);
  const namedAttributes = new Set(attributes.filter((attribute) => namesSecret(attribute, text)));
  if (namedAttributes.size === 0 && !namesSecretElement(name)) return { spans: [], end };
  const spans = attributes
    .filter(
      (attribute) =>
        !namedAttributes.has(attribute) &&
        !DESCRIPTIVE_ATTRIBUTE_NAMES.has(attribute.name.toLowerCase()),
    )
    .map((attribute) => attribute.value);
  if (text.charAt(end) === '>') {
    spans.push({ start: end + 1, end: endOfValue(name, end + 1) });
  }
  return { spans, end };
};

const sensitiveElementTagSpans = (source: KeyedSource, tags: ElementTags): readonly Span[] => {
  const spans: Span[] = [];
  let starts = tags.starts;
  for (let pass = 0; pass < NESTED_TAG_PASSES && starts.length > 0; pass += 1) {
    const endOfValue = elementValueEnds(source.text, tags);
    const inside: ElementTagStart[] = [];
    let scannedUpTo = 0;
    for (const tag of starts) {
      if (tag.start < scannedUpTo) {
        inside.push(tag);
        continue;
      }
      const scanned = secretTagSpans(source, tag, endOfValue);
      for (const span of scanned.spans) spans.push(span);
      scannedUpTo = scanned.end;
    }
    starts = inside;
  }
  return spans;
};

const sensitiveHeaderPairSpans = (source: KeyedSource): readonly Span[] =>
  keyedValueSpans(source, HEADER_PAIR_IN_TEXT_PATTERN, (found) => {
    const valueStart = found.index + found[0].length;
    return {
      key: found[2] ?? '',
      keyStart: found.index,
      holder: 'plain',
      valueStart,
      resumeAt: valueStart,
      holderClosed: true,
    };
  });

const sensitiveCallPairSpans = (source: KeyedSource): readonly Span[] =>
  keyedValueSpans(source, SECRET_CALL_PAIR_PATTERN, (found) => {
    const key = found[1] ?? '';
    return {
      key,
      keyStart: found.index,
      holder: 'plain',
      valueStart: found.index + found[0].length,
      resumeAt: found.index + key.length,
      holderClosed: true,
    };
  });

const sensitiveFlagSpans = (source: KeyedSource): readonly Span[] =>
  keyedValueSpans(source, COMMAND_LINE_FLAG_IN_TEXT_PATTERN, (found) => {
    const valueStart = found.index + found[0].length;
    return {
      key: found[1] ?? '',
      keyStart: found.index,
      holder: 'plain',
      valueStart,
      resumeAt: valueStart,
      holderClosed: QUOTE_CHARACTERS.some((quote) => found[0].includes(quote)),
    };
  });

const patternSpans = (pattern: RegExp) => {
  const search = new RegExp(pattern.source, `${pattern.flags.replace('g', '')}g`);
  return (text: string): readonly Span[] =>
    Array.from(text.matchAll(search), (found) => ({
      start: found.index,
      end: found.index + found[0].length,
    }));
};

const tokenRunEnd = (text: string, from: number): number => {
  WEB_TOKEN_RUN_PATTERN.lastIndex = from;
  return from + (WEB_TOKEN_RUN_PATTERN.exec(text)?.[0].length ?? 0);
};

const nextPlainShape = (text: string, from: number): Span | null => {
  BASELINE_PLAIN_SHAPE_PATTERN.lastIndex = from;
  const found = BASELINE_PLAIN_SHAPE_PATTERN.exec(text);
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
  const starts = BASELINE_WEB_TOKEN_START_PATTERN;
  return (text: string, from: number): Span | null => {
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

const baselineShapeSpans = (text: string): readonly Span[] => {
  const finders = [nextPlainShape, webTokenFinder()];
  const pending: (Span | null | undefined)[] = [undefined, undefined];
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
  Array.from(text.matchAll(BASELINE_ASSIGNMENT_IN_TEXT_PATTERN), (found) => ({
    key: found[1] ?? '',
    value: found[3] ?? '',
    end: found.index + found[0].length,
  }))
    .filter(({ key, value }) => value.length > 0 && isSensitiveContextKey(key))
    .map(({ value, end }) => ({ start: end - value.length, end }));

interface Rendering {
  readonly text: string;
  readonly pieces: readonly RenderedPiece[];
}

const rendered = (raw: string, removed: readonly Span[]): Rendering => {
  if (removed.length === 0) return { text: raw, pieces: [] };
  const pieces: RenderedPiece[] = [];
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
  return { text, pieces };
};

const removedBy = (
  raw: string,
  passes: readonly ((text: string) => readonly Span[])[],
): readonly Span[] => {
  let removed: readonly Span[] = [];
  for (const pass of passes) {
    const current = rendered(raw, removed);
    removed = mergeSpans(removed.concat(projectSpans(pass(current.text), current.pieces)));
  }
  return removed;
};

const baselinePasses = [baselineShapeSpans, baselineAssignmentSpans];
const sensitiveKeyedSpans = (text: string): readonly Span[] => {
  const source = {
    text,
    probes: keyedValueProbes(text),
    quotedEndAt: quotedValueEndLookup(text),
    quoteContextAt: openingQuoteContextLookup(text),
    lineEndAt: lineEndLookup(text),
  };
  const tags = scanElementTags(text);
  return [
    ...sensitiveAssignmentSpans(source),
    ...sensitiveQuotedSpacedKeySpans(source),
    ...sensitiveElementSpans(text, tags),
    ...sensitiveElementTagSpans(source, tags),
    ...sensitiveCallPairSpans(source),
    ...sensitiveHeaderPairSpans(source),
    ...sensitiveFlagSpans(source),
  ];
};

const passes = [
  patternSpans(PRIVATE_KEY_BLOCK_IN_TEXT_PATTERN),
  sensitiveKeyedSpans,
  patternSpans(SENSITIVE_VALUE_IN_TEXT_PATTERN),
];

export const sanitizeErrorText = (text: string): string =>
  rendered(text, mergeSpans([...removedBy(text, baselinePasses), ...removedBy(text, passes)])).text;
