import { SECRET_FORMS } from './secret-forms.js';
import {
  entrySecretStarts,
  flagSecretStart,
  hiddenMembers,
  isRawJSON,
  jsonPartsIn,
  type JsonPart,
} from './structure.js';
import { urlKeySpans, type Span } from './url-secrets.js';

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
const WIDER_SECRET_NOUNS = ['passwd', 'pwd', 'passcode', 'signature'];
const QUALIFIERS_THAT_MAKE_A_NOUN_SECRET = {
  assertion: ['client'],
  id: ['session'],
  key: ['encryption', 'master', 'shared', 'signing'],
};
const WIDER_SECRET_ENDINGS = [
  ...WIDER_SECRET_NOUNS,
  ...Object.entries(QUALIFIERS_THAT_MAKE_A_NOUN_SECRET).flatMap(([noun, qualifiers]) =>
    qualifiers.map((qualifier) => `${qualifier}${noun}`),
  ),
];
const NAME_VERSION_PATTERN = /[._-][vV]?[0-9]+$/u;
const NAME_VERSION_IN_TEXT_PATTERN = /[._-][vV]?[0-9]/u;
const ENVIRONMENT_SECRET_NAME_PATTERN =
  /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*_(?:TOKEN|KEY|SECRET|PASSWORD|PASSPHRASE|CREDENTIALS?)$/u;
const SECRET_LOCATION_NAME_PATTERN = /(?:[-_](?:fd|file|path)|Fd|File|Path)$/u;
const ENVIRONMENT_PUBLIC_VALUE_NAME_PATTERN = /(?:^|_)(?:PUBLIC|IDEMPOTENCY)_KEY$/u;
const JSON_WEB_KEY_PRIVATE_MEMBERS = new Set(['d', 'p', 'q', 'dp', 'dq', 'qi', 'oth', 'k']);
const KEY_CHARACTER_CLASS = '[A-Za-z0-9_]';
const SEPARATOR_CHARACTER_CLASS = String.raw`[\p{Zs}\t]`;
const STRUCTURE_CLOSE_CHARACTERS = String.raw`)\]}`;
const STRUCTURE_CLOSE_ONLY_PATTERN = new RegExp(`^[${STRUCTURE_CLOSE_CHARACTERS}]+$`, 'u');
const QUOTE_CHARACTERS = ['"', "'", '`'] as const;
const QUOTE_CHARACTER_SET: ReadonlySet<string> = new Set(QUOTE_CHARACTERS);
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
const ESCAPED_URL_PASSWORD_IN_TEXT_PATTERN = /(?<=:\\+\/\\+\/)[^\s/?#@:]*:[^\s/?#@]+(?=@)/g;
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
const ELEMENT_NAME = '[A-Za-z][A-Za-z0-9_.:-]*';
const ELEMENT_OPEN_TAG_PATTERN = new RegExp(`<(${ELEMENT_NAME})(?:\\s[^<>]*)?(?<!\\/)>`, 'g');
const ELEMENT_CLOSE_TAG_PATTERN = new RegExp(`</(${ELEMENT_NAME})\\s*>`, 'g');
const UNCLOSED_ELEMENT_VALUE_PATTERN = /[A-Za-z0-9_+/=-][^\n<]*/y;
const ELEMENT_TAG_START_PATTERN = new RegExp(`<(${ELEMENT_NAME})(?=[\\s/>])`, 'g');
const ATTRIBUTE_AT_PATTERN =
  /[\s\p{Cf}]*((?:[^\s\p{Cf}=<>/]|\/(?!>))*)[\s\p{Cf}]*(=[\s\p{Cf}]*)?/uy;
const UNQUOTED_ATTRIBUTE_VALUE_PATTERN = /(?:[^\s\p{Cf}<>/]|\/(?!>))*/uy;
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
const OPERATOR_TAIL_END = String.raw`(?:\s+(?=\S)|(?=\\*${QUOTE_CHARACTER_CLASS}))`;
const OPERATOR_TAIL_PATTERN = new RegExp(
  String.raw`(?<=[:\uff1a])[:=\uff1a]+${OPERATOR_TAIL_END}|(?<==)[:\uff1a][:=\uff1a]*${OPERATOR_TAIL_END}`,
  'uy',
);
const FLAG_VALUE_SEPARATOR = String.raw`(?:=|${SEPARATOR_CHARACTER_CLASS}+|\\*${QUOTE_CHARACTER_CLASS}${SEPARATOR_CHARACTER_CLASS}*,${SEPARATOR_CHARACTER_CLASS}*(?:\r?\n${SEPARATOR_CHARACTER_CLASS}*)?)`;
const COMMAND_LINE_FLAG_SOURCE = String.raw`(?<![A-Za-z0-9_-])[_0-9]*--?([A-Za-z][A-Za-z0-9_-]*)${FLAG_VALUE_SEPARATOR}`;
const FLAG_AT_PATTERN = new RegExp(COMMAND_LINE_FLAG_SOURCE, 'uy');
const COMMAND_LINE_FLAG_IN_TEXT_PATTERN = new RegExp(COMMAND_LINE_FLAG_SOURCE, 'gu');
const PASSWORD_FLAG_IN_TEXT_PATTERN = new RegExp(
  String.raw`(?<![A-Za-z0-9_-])-p${FLAG_VALUE_SEPARATOR}`,
  'gu',
);
const LOGIN_FLAG_IN_TEXT_PATTERN = new RegExp(
  String.raw`(?<![A-Za-z0-9_-])(-[uU]|--(?:proxy-)?user)${FLAG_VALUE_SEPARATOR}(\\*${QUOTE_CHARACTER_CLASS})?`,
  'gu',
);
const LONGEST_COMMAND = 12;
const LEVELS_READ_AS_STRUCTURE = 3;
const UNQUOTED_PASSWORD_AT_PATTERN = /[^\s"'`]*/uy;
const NAMING_MEMBER_IN_TEXT_PATTERN = new RegExp(
  String.raw`(?<![A-Za-z0-9_-])(?!(?<=\\)\\)(?:\\*${QUOTE_CHARACTER_CLASS})?(?:name|key)(?:\\*${QUOTE_CHARACTER_CLASS})?\s*:\s*\\*${QUOTE_CHARACTER_CLASS}([^\r\n\\${QUOTE_CHARACTERS.join('')}]+)\\*${QUOTE_CHARACTER_CLASS}`,
  'giu',
);
const ASSIGNMENT_CHARACTERS: ReadonlySet<string> = new Set([':', '=', '\uff1a']);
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
const OPENING_QUOTE_PATTERN = new RegExp(String.raw`^\\*${QUOTE_CHARACTER_CLASS}`, 'u');
const QUOTE_AT_PATTERN = new RegExp(String.raw`\\*${QUOTE_CHARACTER_CLASS}`, 'uy');
const COMMENT_START_PATTERN = /^\/\/(?:\s|$)/u;
const OPENING_QUOTE_CONTEXT_PATTERN = new RegExp(String.raw`(?<=(?:^|[\s([{,:=<>])\p{Cf}*)`, 'uy');
const ASSIGNMENT_CHARACTER_PATTERN = /[:=\uff1a]/u;
const KEY_SPACING_PATTERN = /[\s\p{Cf}]/u;
const QUOTE_OR_BACKSLASH_PATTERN = new RegExp(String.raw`[\\${QUOTE_CHARACTERS.join('')}]`, 'u');
const KEY_RUN_CHARACTER_PATTERN = /[A-Za-z0-9_.$-]/u;
const VALUE_TAIL_AFTER_OPERATOR_PATTERN = new RegExp(
  String.raw`[\s\\${QUOTE_CHARACTERS.join('')}]`,
  'u',
);
const HOLDER_LOOK_BACK_PATTERN = new RegExp(String.raw`${SEPARATOR_CHARACTER_CLASS}|-`, 'u');
const AFTER_HOLDER_CLOSE_PATTERN = new RegExp(String.raw`${SEPARATOR_CHARACTER_CLASS}*`, 'uy');
const NOTHING_AFTER_HOLDER_PATTERN = new RegExp(
  String.raw`(?=[\r\n,;${STRUCTURE_CLOSE_CHARACTERS}]|$)`,
  'uy',
);
const HEADER_VALUE_CLOSE_PATTERN = new RegExp(
  String.raw`${SEPARATOR_CHARACTER_CLASS}*(?:[,${STRUCTURE_CLOSE_CHARACTERS}]|\r|\n|$)`,
  'uy',
);
const CONTINUED_STRING_PATTERN = new RegExp(
  String.raw`^${SEPARATOR_CHARACTER_CLASS}*\+${SEPARATOR_CHARACTER_CLASS}*(?:\r?\n${SEPARATOR_CHARACTER_CLASS}*)?(?=\\*${QUOTE_CHARACTER_CLASS})`,
  'u',
);
const FOLLOWING_GROUP_PATTERN = new RegExp(
  String.raw`^${SEPARATOR_CHARACTER_CLASS}*(?:\{|<|\[(?!REDACTED\]))`,
  'u',
);

const normalizeContextKey = (key: string): string => key.replace(/[^a-z0-9]+/gi, '').toLowerCase();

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

const isSecretName = (key: string, holder: ContextKeyHolder = 'plain'): boolean => {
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

const isWiderSecretName = (name: string): boolean => {
  const versionless = name.replace(NAME_VERSION_PATTERN, '');
  if (SECRET_LOCATION_NAME_PATTERN.test(versionless)) return false;
  const compact = normalizeContextKey(versionless);
  return (
    WIDER_SECRET_ENDINGS.some((ending) => compact.endsWith(ending)) || isSecretName(versionless)
  );
};

export const isSensitiveContextKey = (key: string, holder: ContextKeyHolder = 'plain'): boolean =>
  isSecretName(key, holder) || isWiderSecretName(key);

type KeyOf = (name: string, spaced?: 'spaced') => string;

const knownKey: KeyOf = (name, spaced) =>
  spaced !== undefined && !isSpacedSecretName(name) ? '' : name;

const widerKey: KeyOf = (name) =>
  !isSecretName(name) && isWiderSecretName(name) ? 'password' : '';

const quotedValueEnd = (text: string, start: number, quote: string): number => {
  const escapes = quote.length - 1;
  const closing = quote.charAt(escapes);
  const escapePeriod = 2 * (escapes + 1);
  for (let index = start + quote.length; index < text.length; index += 1) {
    const character = text.charAt(index);
    if (character === '\n') return index;
    if (character === '\\' || character === closing) {
      let run = 0;
      while (text.charAt(index + run) === '\\') run += 1;
      const after = index + run;
      if (text.charAt(after) === '\n' && run % 2 === 1) {
        index = after;
        continue;
      }
      const closes = text.charAt(after) === closing;
      if (closes && run % escapePeriod === escapes) return after + 1;
      index = closes ? after : after - 1;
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

const withFollowingGroups = (text: string, end: number): number => {
  let extended = end;
  for (let group = FOLLOWING_GROUP_PATTERN.exec(text.slice(extended)); group !== null; ) {
    extended = groupEnd(text, extended + group[0].length - 1);
    group = FOLLOWING_GROUP_PATTERN.exec(text.slice(extended));
  }
  return extended;
};

const matchesAt = (sticky: RegExp, text: string, index: number): boolean => {
  sticky.lastIndex = index;
  return sticky.test(text);
};

const holderQuoteBefore = (text: string, keyStart: number): string => {
  let index = keyStart;
  while (index > 0 && HOLDER_LOOK_BACK_PATTERN.test(text.charAt(index - 1))) index -= 1;
  const quote = text.charAt(index - 1);
  if (!QUOTE_CHARACTER_SET.has(quote) || text.charAt(index - 2) === '\\') return '';
  return matchesAt(OPENING_QUOTE_CONTEXT_PATTERN, text, index - 1) ? quote : '';
};

const LINE_BREAKS: ReadonlySet<string> = new Set(['\n', '\r']);

const headerValueEnd = (text: string, start: number, quote: string): number => {
  for (let index = start; index < text.length; index += 1) {
    const character = text.charAt(index);
    if (LINE_BREAKS.has(character)) return index;
    if (quote === '') continue;
    if (character === '\\' && !LINE_BREAKS.has(text.charAt(index + 1))) index += 1;
    else if (character === quote && matchesAt(HEADER_VALUE_CLOSE_PATTERN, text, index + 1)) {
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

const unquotedValueEnd = (text: string, { keyStart, start, key }: KeyedValue): number => {
  const quote = holderQuoteBefore(text, keyStart);
  const { token } = unquotedToken(text, start);
  if (HEADER_LINE_KEY_PATTERN.test(key) || (COOKIE_KEY_PATTERN.test(key) && token.includes('='))) {
    return headerValueEnd(text, start, quote);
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
      if (assigns && (isSecretName(named) || isSecretName(named, 'json-web-key'))) {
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

const quotedValue = (text: string, start: number, quote: string): AssignedValue => {
  let end = quotedValueEnd(text, start, quote);
  let last = quote;
  let joinedKeyStart = text.length;
  for (let joined = CONTINUED_STRING_PATTERN.exec(text.slice(end)); joined !== null; ) {
    const segmentStart = end + joined[0].length;
    const segmentQuote = OPENING_QUOTE_PATTERN.exec(text.slice(segmentStart))?.[0] ?? quote;
    const segmentEnd = quotedValueEnd(text, segmentStart, segmentQuote);
    last = segmentQuote;
    end = segmentEnd;
    if (ASSIGNMENT_AHEAD_PATTERN.test(text.slice(segmentEnd))) {
      joinedKeyStart = segmentStart;
      break;
    }
    joined = CONTINUED_STRING_PATTERN.exec(text.slice(end));
  }
  const closed =
    end - start > quote.length && text.charAt(end - 1) === last.charAt(last.length - 1);
  return { end, opening: quote, closing: closed ? quote : '', joinedKeyStart };
};

const startsComment = (text: string, start: number): boolean =>
  COMMENT_START_PATTERN.test(text.slice(start, start + 3));

const valueShape = (text: string, found: KeyedValue): AssignedValue => {
  const { start } = found;
  const first = text.charAt(start);
  if (first === '{' || first === '[' || first === '<') {
    return { end: withFollowingGroups(text, groupEnd(text, start)), opening: '', closing: '' };
  }
  const quote = OPENING_QUOTE_PATTERN.exec(text.slice(start))?.[0];
  if (quote !== undefined) return quotedValue(text, start, quote);
  if (startsComment(text, start)) return { end: start, opening: '', closing: '' };
  return {
    end: withFollowingGroups(text, unquotedValueEnd(text, found)),
    opening: '',
    closing: '',
  };
};

const opensPlainQuote = (text: string, start: number): boolean => {
  const quote = OPENING_QUOTE_PATTERN.exec(text.slice(start))?.[0] ?? '';
  return quote.endsWith('"') || quote.endsWith("'");
};

const assignedValue = (text: string, found: KeyedValue): AssignedValue => {
  const { start } = found;
  const { token } = unquotedToken(text, start);
  const placeholder =
    USAGE_PLACEHOLDER_PATTERN.test(token) &&
    !FOLLOWING_GROUP_PATTERN.test(text.slice(start + token.length));
  if (STRUCTURE_CLOSE_ONLY_PATTERN.test(token) || placeholder) {
    return { end: start, opening: '', closing: '' };
  }
  const shaped = valueShape(text, found);
  if (opensPlainQuote(text, start) || startsComment(text, start)) return shaped;
  const tokenEnd = start + token.length;
  return tokenEnd >= shaped.end && tokenEnd > start
    ? { end: tokenEnd, opening: '', closing: '' }
    : shaped;
};

const holdsNoValue = (value: AssignedValue, start: number): boolean =>
  value.end - start <= value.opening.length + value.closing.length;

interface MarkedObjects {
  readonly objects: readonly Span[];
  readonly outside: readonly { readonly mark: number; readonly quoted: boolean }[];
}

const objectsAround = (text: string, marks: readonly number[]): MarkedObjects => {
  const objects: Span[] = [];
  const outside: { mark: number; quoted: boolean }[] = [];
  const opened: { readonly start: number; marked: boolean }[] = [];
  let quote = '';
  let next = 0;
  if (marks.length === 0) return { objects, outside };
  for (let index = 0; index < text.length; index += 1) {
    for (let mark = marks[next]; mark !== undefined && mark <= index; mark = marks[next]) {
      const holder = opened.at(-1);
      if (holder === undefined) outside.push({ mark, quoted: quote !== '' });
      else holder.marked = true;
      next += 1;
    }
    const character = text.charAt(index);
    if (quote !== '') {
      if (character === '\\') index += 1;
      else if (character === quote) quote = '';
    } else if (QUOTE_CHARACTER_SET.has(character)) {
      quote = character;
    } else if (character === '{') {
      opened.push({ start: index, marked: false });
    } else if (character === '}') {
      const closed = opened.pop();
      if (closed?.marked === true) objects.push({ start: closed.start, end: index + 1 });
    }
  }
  for (const left of opened) {
    if (left.marked) objects.push({ start: left.start, end: text.length });
  }
  return { objects: mergedSpans(objects), outside };
};

const jsonWebKeyObjects = (text: string): readonly Span[] => {
  const marks = Array.from(text.matchAll(JSON_WEB_KEY_IN_TEXT_PATTERN), (found) => found.index);
  const { objects, outside } = objectsAround(text, marks);
  return outside.length === 0 ? objects : [{ start: 0, end: text.length }];
};

const keyHolderAt = (text: string): ((index: number) => ContextKeyHolder) => {
  const objects = jsonWebKeyObjects(text);
  return (index) => {
    let low = 0;
    let high = objects.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if ((objects[middle]?.end ?? 0) <= index) low = middle + 1;
      else high = middle;
    }
    return (objects[low]?.start ?? text.length) <= index ? 'json-web-key' : 'plain';
  };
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

const innerKeyResume = (text: string, start: number, value: AssignedValue): number => {
  if (value.opening !== '') return text.length;
  const { token, innerKeyStart } = unquotedToken(text, start);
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

const afterOperatorTail = (text: string, start: number): number =>
  start + (stickyMatch(OPERATOR_TAIL_PATTERN, text, start)?.[0].length ?? 0);

const sensitiveKeyEnd = (text: string, start: number, holder: ContextKeyHolder): number => {
  const flag = stickyMatch(FLAG_AT_PATTERN, text, start);
  if (flag !== null && isSecretName(flag[1] ?? '')) return start + flag[0].length;
  const key = stickyMatch(KEY_AT_PATTERN, text, start);
  if (key !== null && isSecretName(key[1] ?? '', holder)) return start + key[0].length;
  return -1;
};

interface KeyedSpan {
  readonly span: Span;
  readonly resumeAt: number;
}

const holderOpeningBefore = (text: string, keyStart: number): string => {
  let index = keyStart;
  while (index > 0 && HOLDER_LOOK_BACK_PATTERN.test(text.charAt(index - 1))) index -= 1;
  if (!QUOTE_CHARACTER_SET.has(text.charAt(index - 1))) return '';
  let opening = index - 1;
  while (opening > 0 && text.charAt(opening - 1) === '\\') opening -= 1;
  return matchesAt(OPENING_QUOTE_CONTEXT_PATTERN, text, opening) ? text.slice(opening, index) : '';
};

interface KeyedValueContext {
  readonly holder: ContextKeyHolder;
  readonly holderOpening: string;
  readonly redactedUpTo: number;
}

const keyedValue = (
  text: string,
  found: KeyedValue,
  { holder, holderOpening, redactedUpTo }: KeyedValueContext,
): KeyedSpan | null => {
  const { start } = found;
  const quote = OPENING_QUOTE_PATTERN.exec(text.slice(start))?.[0] ?? '';
  if (quote !== '' && quote === holderOpening) {
    const closed = start + quote.length;
    const next = closed + (stickyMatch(AFTER_HOLDER_CLOSE_PATTERN, text, closed)?.[0].length ?? 0);
    if (matchesAt(NOTHING_AFTER_HOLDER_PATTERN, text, next)) return null;
    if (next > closed) {
      return keyedValue(
        text,
        { ...found, start: next },
        { holder, holderOpening: '', redactedUpTo },
      );
    }
  }
  const contentStart = start + quote.length;
  const innerKeyEnd = sensitiveKeyEnd(text, contentStart, holder);
  if (innerKeyEnd > contentStart) {
    if (quote === '' || contentStart <= redactedUpTo) {
      const opensCookies = COOKIE_KEY_PATTERN.test(found.key) && start >= redactedUpTo;
      const end = opensCookies ? Math.max(innerKeyEnd, unquotedValueEnd(text, found)) : innerKeyEnd;
      return { span: { start: contentStart, end }, resumeAt: start };
    }
    const quoted = quotedValue(text, start, quote);
    return {
      span: { start: contentStart, end: quoted.end - quoted.closing.length },
      resumeAt: start,
    };
  }
  const value = assignedValue(text, found);
  if (holdsNoValue(value, start)) return null;
  return {
    span: { start: start + value.opening.length, end: value.end - value.closing.length },
    resumeAt: Math.min(
      trailingKeyStart(text, start, value),
      credentialStart(text, start, value.end),
      innerKeyResume(text, start, value),
      value.joinedKeyStart ?? text.length,
    ),
  };
};

const keyedValueSpans = (
  text: string,
  search: RegExp,
  matchOf: (found: RegExpExecArray) => KeyedValueMatch,
): readonly Span[] => {
  search.lastIndex = 0;
  const spans: Span[] = [];
  let redactedUpTo = 0;
  for (let found = search.exec(text); found !== null; found = search.exec(text)) {
    const { key, keyStart, holder, valueStart, resumeAt, holderClosed } = matchOf(found);
    search.lastIndex = resumeAt;
    if (!isSecretName(key, holder)) continue;
    const value = keyedValue(
      text,
      { keyStart, start: afterOperatorTail(text, valueStart), key },
      {
        holder,
        holderOpening: holderClosed ? '' : holderOpeningBefore(text, keyStart),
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

const withPrecedingWord = (text: string, keyStart: number, name: string, keyOf: KeyOf): string => {
  const key = keyOf(name);
  if (isSecretName(key)) return key;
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
  const joined = keyOf(`${text.slice(wordStart, wordEnd)} ${name}`, 'spaced');
  return wordStart < wordEnd && joined !== '' ? joined : key;
};

const sensitiveAssignmentSpans = (text: string, keyOf: KeyOf): readonly Span[] => {
  const holderAt = keyHolderAt(text);
  return keyedValueSpans(text, ASSIGNMENT_KEY_IN_TEXT_PATTERN, (found) => {
    const separator = found[4] ?? '=';
    const afterSeparator = found.index + found[0].lastIndexOf(separator) + separator.length;
    const valueStart = found.index + found[0].length;
    return {
      key:
        found[2] === undefined
          ? withPrecedingWord(text, found.index, found[3] ?? '', keyOf)
          : keyOf(found[2]),
      keyStart: found.index,
      holder: holderAt(found.index),
      valueStart,
      resumeAt: afterSeparator,
      holderClosed: false,
    };
  });
};

const sensitiveQuotedSpacedKeySpans = (text: string, keyOf: KeyOf): readonly Span[] =>
  keyedValueSpans(text, QUOTED_SPACED_KEY_IN_TEXT_PATTERN, (found) => {
    const separator = found[3] ?? '=';
    return {
      key: keyOf(found[2] ?? '', 'spaced'),
      keyStart: found.index,
      holder: 'plain',
      valueStart: found.index + found[0].length,
      resumeAt: found.index + found[0].lastIndexOf(separator) + separator.length,
      holderClosed: false,
    };
  });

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

const withoutPrefix = (name: string): string => name.slice(name.lastIndexOf(':') + 1);

const namesSecretElement = (name: string, keyOf: KeyOf): boolean =>
  isSecretName(keyOf(withoutPrefix(name)));

const elementTags = (text: string): ElementTags => ({
  openings: tagsByName(text, ELEMENT_OPEN_TAG_PATTERN),
  closings: tagsByName(text, ELEMENT_CLOSE_TAG_PATTERN),
});

const sensitiveElementSpans = (text: string, tags: ElementTags, keyOf: KeyOf): readonly Span[] => {
  const spans: Span[] = [];
  for (const found of text.matchAll(new RegExp(ELEMENT_OPEN_TAG_PATTERN.source, 'g'))) {
    const name = found[1] ?? '';
    if (!namesSecretElement(name, keyOf) && !tagNamesSecret(found[0], name, keyOf)) continue;
    const start = found.index + found[0].length;
    spans.push({ start, end: elementValueEnd(text, name, start, tags) });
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

const attributeValueAt = (text: string, start: number): AttributeValue => {
  const quote = stickyMatch(QUOTE_AT_PATTERN, text, start)?.[0];
  if (quote !== undefined) {
    const end = quotedValueEnd(text, start, quote);
    const closed = end - start > quote.length && text.charAt(end - 1) === quote.at(-1);
    return {
      value: { start: start + quote.length, end: closed ? end - quote.length : end },
      end,
      closed,
    };
  }
  const end = start + (stickyMatch(UNQUOTED_ATTRIBUTE_VALUE_PATTERN, text, start)?.[0].length ?? 0);
  return { value: { start, end }, end, closed: true };
};

const elementAttributes = (
  text: string,
  start: number,
): { attributes: readonly ElementAttribute[]; end: number } => {
  const attributes: ElementAttribute[] = [];
  let index = start;
  for (
    let found = stickyMatch(ATTRIBUTE_AT_PATTERN, text, index);
    found !== null && found[0].length > 0;
    found = stickyMatch(ATTRIBUTE_AT_PATTERN, text, index)
  ) {
    index += found[0].length;
    if (found[2] === undefined) continue;
    const assigned = attributeValueAt(text, index);
    attributes.push({ name: found[1] ?? '', value: assigned.value });
    index = Math.max(assigned.end, index);
    if (!assigned.closed) break;
  }
  return { attributes, end: index };
};

const namesSecret = ({ name, value }: ElementAttribute, text: string, keyOf: KeyOf): boolean =>
  ATTRIBUTE_NAMING_KEY_PATTERN.test(withoutPrefix(name)) &&
  isSecretName(keyOf(text.slice(value.start, value.end)));

const tagNamesSecret = (tag: string, name: string, keyOf: KeyOf): boolean =>
  elementAttributes(tag, name.length + 1).attributes.some((attribute) =>
    namesSecret(attribute, tag, keyOf),
  );

const secretTagSpans = (
  text: string,
  found: RegExpExecArray,
  tags: ElementTags,
  keyOf: KeyOf,
): { readonly spans: readonly Span[]; readonly end: number } => {
  const name = found[1] ?? '';
  const { attributes, end } = elementAttributes(text, found.index + found[0].length);
  const namedAttributes = new Set(
    attributes.filter((attribute) => namesSecret(attribute, text, keyOf)),
  );
  if (namedAttributes.size === 0 && !namesSecretElement(name, keyOf)) return { spans: [], end };
  const spans = attributes
    .filter(
      (attribute) =>
        !namedAttributes.has(attribute) &&
        !DESCRIPTIVE_ATTRIBUTE_NAMES.has(attribute.name.toLowerCase()),
    )
    .map((attribute) => attribute.value);
  if (text.charAt(end) === '>') {
    spans.push({ start: end + 1, end: elementValueEnd(text, name, end + 1, tags) });
  }
  return { spans, end };
};

const sensitiveElementTagSpans = (
  text: string,
  tags: ElementTags,
  keyOf: KeyOf,
): readonly Span[] => {
  const spans: Span[] = [];
  const tagStart = new RegExp(ELEMENT_TAG_START_PATTERN.source, 'y');
  let starts = Array.from(
    text.matchAll(new RegExp(ELEMENT_TAG_START_PATTERN.source, 'g')),
    (found) => found.index,
  );
  for (let pass = 0; pass < NESTED_TAG_PASSES && starts.length > 0; pass += 1) {
    const inside: number[] = [];
    let scannedUpTo = 0;
    for (const start of starts) {
      const found = start < scannedUpTo ? null : stickyMatch(tagStart, text, start);
      if (found === null) {
        inside.push(start);
        continue;
      }
      const scanned = secretTagSpans(text, found, tags, keyOf);
      for (const span of scanned.spans) spans.push(span);
      scannedUpTo = scanned.end;
    }
    starts = inside;
  }
  return spans;
};

const sensitiveHeaderPairSpans = (text: string, keyOf: KeyOf): readonly Span[] =>
  keyedValueSpans(text, HEADER_PAIR_IN_TEXT_PATTERN, (found) => {
    const valueStart = found.index + found[0].length;
    return {
      key: keyOf(found[2] ?? ''),
      keyStart: found.index,
      holder: 'plain',
      valueStart,
      resumeAt: valueStart,
      holderClosed: true,
    };
  });

const sensitiveCallPairSpans = (text: string, keyOf: KeyOf): readonly Span[] =>
  keyedValueSpans(text, SECRET_CALL_PAIR_PATTERN, (found) => {
    const name = found[1] ?? '';
    return {
      key: keyOf(name),
      keyStart: found.index,
      holder: 'plain',
      valueStart: found.index + found[0].length,
      resumeAt: found.index + name.length,
      holderClosed: true,
    };
  });

const flagValueSpans = (text: string, search: RegExp, keyOf: KeyOf): readonly Span[] =>
  keyedValueSpans(text, search, (found) => {
    const valueStart = found.index + found[0].length;
    return {
      key: keyOf(found[1] ?? ''),
      keyStart: found.index,
      holder: 'plain',
      valueStart,
      resumeAt: valueStart,
      holderClosed: QUOTE_CHARACTERS.some((quote) => found[0].includes(quote)),
    };
  });

const commandBefore = (text: string, flagStart: number): string =>
  SPACE_CHARACTER_PATTERN.test(text.charAt(flagStart - 1))
    ? text.slice(Math.max(0, flagStart - LONGEST_COMMAND), flagStart - 1)
    : '';

const passwordFlagSpans = (text: string): readonly Span[] =>
  keyedValueSpans(text, PASSWORD_FLAG_IN_TEXT_PATTERN, (found) => {
    const valueStart = found.index + found[0].length;
    const command = found[0].trim() === '-p' ? commandBefore(text, found.index) : '';
    return {
      key: flagSecretStart(command, '-p', text.slice(valueStart)) === undefined ? '' : 'password',
      keyStart: found.index,
      holder: 'plain',
      valueStart,
      resumeAt: valueStart,
      holderClosed: QUOTE_CHARACTERS.some((quote) => found[0].includes(quote)),
    };
  });

const loginPasswordSpans = (text: string): readonly Span[] => {
  const spans: Span[] = [];
  const search = new RegExp(LOGIN_FLAG_IN_TEXT_PATTERN.source, LOGIN_FLAG_IN_TEXT_PATTERN.flags);
  for (let found = search.exec(text); found !== null; found = search.exec(text)) {
    const [matched, flag = '', quote = ''] = found;
    const login = found.index + matched.length;
    const command = matched.trim() === flag ? commandBefore(text, found.index) : '';
    const secretStart = flagSecretStart(command, flag, text.slice(login));
    if (secretStart === undefined) continue;
    const start = login + secretStart;
    let end = start + (stickyMatch(UNQUOTED_PASSWORD_AT_PATTERN, text, start)?.[0].length ?? 0);
    if (quote !== '') {
      const quoted = quotedValue(text, login - quote.length, quote);
      end = quoted.end - quoted.closing.length;
    }
    if (end > start) spans.push({ start, end });
    search.lastIndex = Math.max(end, start);
  }
  return spans;
};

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
    .filter(({ key, value }) => value.length > 0 && isSecretName(key))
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
const keyedSpans =
  (keyOf: KeyOf) =>
  (text: string): readonly Span[] => {
    const tags = elementTags(text);
    return [
      ...sensitiveAssignmentSpans(text, keyOf),
      ...sensitiveQuotedSpacedKeySpans(text, keyOf),
      ...sensitiveElementSpans(text, tags, keyOf),
      ...sensitiveElementTagSpans(text, tags, keyOf),
      ...sensitiveCallPairSpans(text, keyOf),
      ...sensitiveHeaderPairSpans(text, keyOf),
      ...flagValueSpans(text, COMMAND_LINE_FLAG_IN_TEXT_PATTERN, keyOf),
    ];
  };

const passes = [
  patternSpans(PRIVATE_KEY_BLOCK_IN_TEXT_PATTERN),
  keyedSpans(knownKey),
  patternSpans(SENSITIVE_VALUE_IN_TEXT_PATTERN),
];
const mayHoldWiderSecretName = (text: string): boolean => {
  const compact = normalizeContextKey(text);
  return (
    WIDER_SECRET_ENDINGS.some((ending) => compact.includes(ending)) ||
    NAME_VERSION_IN_TEXT_PATTERN.test(text)
  );
};

const widerKeyedSpans = (text: string): readonly Span[] => [
  ...(mayHoldWiderSecretName(text) ? keyedSpans(widerKey)(text) : []),
  ...passwordFlagSpans(text),
  ...loginPasswordSpans(text),
];
const passGroups = [
  baselinePasses,
  passes,
  [widerKeyedSpans],
  [patternSpans(ESCAPED_URL_PASSWORD_IN_TEXT_PATTERN)],
  [urlKeySpans],
];

const holdsPosition = (spans: readonly Span[]): ((index: number) => boolean) => {
  let next = 0;
  return (index) => {
    while ((spans[next]?.end ?? Number.POSITIVE_INFINITY) <= index) next += 1;
    return (spans[next]?.start ?? Number.POSITIVE_INFINITY) <= index;
  };
};

const namedRecordSpans = (text: string, parts: readonly JsonPart[]): readonly Span[] => {
  const firstOpening = text.indexOf('{');
  const isRead = holdsPosition(parts);
  const marks = Array.from(text.matchAll(NAMING_MEMBER_IN_TEXT_PATTERN))
    .filter(
      ({ index, 1: name = '' }) =>
        firstOpening !== -1 &&
        index > firstOpening &&
        !isRead(index) &&
        isSensitiveContextKey(name),
    )
    .map(({ index }) => index);
  const { objects, outside } = objectsAround(text, marks);
  const unplaced = outside.find(({ quoted }) => quoted);
  return unplaced === undefined
    ? objects
    : [...objects, { start: text.lastIndexOf('{', unplaced.mark), end: text.length }];
};

const listedWord = (entry: unknown): string | undefined => {
  if (isRawJSON(entry)) return JSON.stringify(entry);
  return typeof entry === 'string' || typeof entry === 'number' ? String(entry) : undefined;
};

const distinctName = (name: string, nextCopy: Map<string, number>): string => {
  let copy = nextCopy.get(name);
  if (copy === undefined) {
    nextCopy.set(name, 2);
    return name;
  }
  let candidate = `${name} (${copy})`;
  while (nextCopy.has(candidate)) {
    copy += 1;
    candidate = `${name} (${copy})`;
  }
  nextCopy.set(name, copy + 1);
  nextCopy.set(candidate, 2);
  return candidate;
};

interface FieldReading {
  readonly text: (text: string) => string;
  readonly holder: ContextKeyHolder;
  readonly visiting: Set<object>;
}

const redactedEntries = (list: readonly unknown[], reading: FieldReading): readonly unknown[] => {
  const starts = entrySecretStarts(Array.from(list, listedWord), isSensitiveContextKey);
  return Array.from(list, (entry, index) => {
    const start = starts[index];
    if (start === undefined) return redactedField(entry, reading);
    return typeof entry === 'string' && start > 0
      ? `${reading.text(entry.slice(0, start))}${REDACTED_VALUE}`
      : REDACTED_VALUE;
  });
};

const redactedMembers = (record: object, outer: FieldReading): object => {
  const members = Object.entries(
    record instanceof Error
      ? {
          ...record,
          name: record.name,
          message: record.message,
          stack: record.stack,
          cause: record.cause,
        }
      : record,
  );
  const holder = members.some(([name]) => name === 'kty') ? 'json-web-key' : outer.holder;
  const hidden = hiddenMembers(members, (name) => isSensitiveContextKey(name, holder));
  const nextCopy = new Map<string, number>();
  return Object.fromEntries(
    members.map(([name, entry], index) => [
      distinctName(outer.text(name), nextCopy),
      hidden[index] === true ? REDACTED_VALUE : redactedField(entry, { ...outer, holder }),
    ]),
  );
};

const redactedField = (field: unknown, reading: FieldReading): unknown => {
  if (typeof field === 'string') return reading.text(field);
  if (typeof field === 'function') return undefined;
  if (typeof field !== 'object' || field === null || isRawJSON(field)) return field;
  if (field instanceof Date) return Date.prototype.toISOString.call(field);
  if (reading.visiting.has(field)) throw new TypeError('Circular log context');
  reading.visiting.add(field);
  const redacted = Array.isArray(field)
    ? redactedEntries(field, reading)
    : redactedMembers(field, reading);
  reading.visiting.delete(field);
  return redacted;
};

interface Removal extends Span {
  readonly replacement: string;
}

const partRemoval = (part: JsonPart, holder: ContextKeyHolder, level: number): Removal | null => {
  const replacement = JSON.stringify(
    redactedField(part.value, {
      text: (text) => sanitizedAt(text, level + 1),
      holder,
      visiting: new Set(),
    }),
  );
  return replacement === JSON.stringify(part.value)
    ? null
    : { start: part.start, end: part.end, replacement };
};

const removalsIn = (text: string, level: number): readonly Removal[] => {
  const parts = level < LEVELS_READ_AS_STRUCTURE ? jsonPartsIn(text) : [];
  const found = Array.from(
    mergedSpans([
      ...passGroups.flatMap((group) => removedBy(text, group)),
      ...namedRecordSpans(text, parts),
    ]),
  );
  const holderAt = parts.length > 0 ? keyHolderAt(text) : () => 'plain' as const;
  const removals: Removal[] = [];
  const hide = (span: Span): void => {
    const last = removals.at(-1);
    if (last !== undefined && last.end > span.start) {
      removals[removals.length - 1] = { ...last, end: Math.max(last.end, span.end) };
    } else removals.push({ ...span, replacement: REDACTED_VALUE });
  };
  let next = 0;
  const hideUpTo = (end: number): void => {
    for (let span = found[next]; span !== undefined && span.end <= end; span = found[next]) {
      hide(span);
      next += 1;
    }
  };
  for (const part of parts) {
    hideUpTo(part.start);
    const quoted = text.charAt(part.start) === '"' ? 1 : 0;
    const before = found[next];
    if (before !== undefined && before.start <= part.start + quoted) {
      found[next] = { start: before.start, end: Math.max(before.end, part.end - quoted) };
      continue;
    }
    while ((found[next]?.end ?? text.length + 1) <= part.end) next += 1;
    const across = found[next];
    if (across !== undefined && across.start < part.end) {
      found[next] = { start: part.end, end: across.end };
    }
    const removal = partRemoval(part, holderAt(part.start), level);
    if (removal !== null) removals.push(removal);
  }
  hideUpTo(text.length);
  return removals;
};

const sanitizedAt = (text: string, level: number): string => {
  let sanitized = '';
  let keptFrom = 0;
  for (const { start, end, replacement } of removalsIn(text, level)) {
    sanitized += text.slice(keptFrom, start) + replacement;
    keptFrom = end;
  }
  return sanitized + text.slice(keptFrom);
};

export const sanitizeErrorText = (text: string): string => sanitizedAt(text, 0);

export const redactedContext = (context: unknown, finish: (text: string) => string): unknown =>
  redactedField(context, {
    text: (text) => finish(sanitizedAt(text, 1)),
    holder: 'plain',
    visiting: new Set(),
  });
