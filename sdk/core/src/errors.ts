import { baselineAssignments } from './baseline-assignments.js';
import { characterRunEndLookup } from './character-run-end.js';
import {
  compoundKeyCandidates,
  quotedKeyStarts,
  type CompoundKeyCandidate,
  type KeyCandidateAt,
  type KeyCandidateStart,
} from './compound-key-candidates.js';
import {
  elementAttributeValueLookup,
  scanAttributePrefix,
  unclosedElementEndLookup,
  type ElementAttributeValueAt,
} from './element-attributes.js';
import { forwardPositionLookup } from './element-positions.js';
import { scanElementTags, type ElementTags, type ElementTagStart } from './element-tags.js';
import { groupRecovery, type GroupRecovery } from './group-recovery.js';
import { holderRecovery, type HolderOpening, type HolderRecovery } from './holder-recovery.js';
import { jsonWebKeyMemberPositions } from './json-web-key-members.js';
import {
  ANGLE_MARKERS,
  GROUP_BRACE_OPENINGS,
  keyedValueProbes,
  QUOTE_CHARACTER_SET,
  REDACTED_VALUE,
  SEPARATOR_CHARACTER_CLASS,
  startsComment,
  STRUCTURE_CLOSE_CHARACTERS,
  type KeyedValueProbes,
} from './keyed-value-probes.js';
import {
  collectKeyedSpans,
  keyedValueScans,
  type KeyedSpan,
  type KeyedValueScans,
  type UnquotedToken,
} from './keyed-value-scans.js';
import { lineEndLookup, type LineEndLookup } from './line-end.js';
import { openingQuoteContextLookup } from './quote-context.js';
import { quotedValueEndLookups } from './quoted-value-end.js';
import { quotedValueRecovery, type QuotedValueRecovery } from './quoted-value-recovery.js';
import { mergeSpans, projectSpans, type RenderedPiece } from './redaction-spans.js';
import type { SanitizerWork } from './sanitizer-work.js';
import {
  baselinePlainShapeFinder,
  privateKeyBlockSpans,
  sensitiveValueSpans,
} from './secret-shape-spans.js';
import { appendEndOrderedSpan, forwardSpanCoverage, type Span } from './span-coverage.js';
import {
  forwardBoundaryWindows,
  observeStructuralReads,
  scanStructuralBoundaries,
  structuralBoundaries,
  type StructuralBoundaries,
  type StructuralScan,
} from './structural-boundaries.js';
import { AUTHORIZATION_SCHEME_SOURCE } from './value-token-classifiers.js';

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
const BASELINE_WEB_TOKEN_START_PATTERN = /eyj/gi;
const WEB_TOKEN_CHARACTER = /^[A-Za-z0-9_-]$/u;
const ATTRIBUTE_NAMING_KEY_PATTERN = /^(?:key|name)$/i;
const NESTED_TAG_PASSES = 3;
const DESCRIPTIVE_ATTRIBUTE_NAMES: ReadonlySet<string> = new Set([
  'encoding',
  'type',
  'xml:lang',
  'xml:space',
]);
const AUTHORIZATION_SCHEME_AT_PATTERN = new RegExp(
  String.raw`${AUTHORIZATION_SCHEME_SOURCE}(?![^\s&;,"'])`,
  'iy',
);
const NUMBERED_LIST_KEY_PATTERN = /mnemonic|phrase/i;
const LONGEST_WORD_LIST = 33;
const WORD_LIST_KEY_PATTERN = /mnemonic|seed|phrase/i;
const HEADER_LINE_KEY_PATTERN = /(?:^|[.-])(?:set-)?cookie$/i;
const COOKIE_KEY_PATTERN = /cookies?$/i;
const NOTHING_AFTER_HOLDER_PATTERN = new RegExp(
  String.raw`(?=[\r\n,;${STRUCTURE_CLOSE_CHARACTERS}]|$)`,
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

const matchesAt = (sticky: RegExp, text: string, index: number): boolean => {
  sticky.lastIndex = index;
  return sticky.test(text);
};

interface KeyedSource {
  readonly text: string;
  readonly work: SanitizerWork | undefined;
  readonly probes: KeyedValueProbes;
  readonly candidates: ReturnType<typeof compoundKeyCandidates>;
  readonly quotedKeyStarts: () => KeyCandidateStart;
  readonly sensitiveKeyEndAt: (start: number, holder: ContextKeyHolder) => number;
  readonly groups: GroupRecovery;
  readonly attributeValueAt: ElementAttributeValueAt;
  readonly unclosedElementEndAt: ReturnType<typeof unclosedElementEndLookup>;
  readonly quotedValueAt: QuotedValueRecovery;
  readonly holders: HolderRecovery;
  readonly scans: KeyedValueScans;
  readonly wordKeySensitivity: Map<number, boolean>;
  readonly lineEndAt: LineEndLookup;
}

interface KeyedValue {
  readonly keyStart: number;
  readonly start: number;
  readonly key: string;
}

interface KeyedValueStart extends KeyedValue {
  readonly quote: string;
  readonly tokenEnd: number;
}

const unquotedValueEnd = (
  source: KeyedSource,
  { keyStart, start, key, tokenEnd }: KeyedValueStart,
): number => {
  const { text } = source;
  const { tokens } = source.scans;
  const quote = source.holders.quoteBefore(keyStart);
  if (
    HEADER_LINE_KEY_PATTERN.test(key) ||
    (COOKIE_KEY_PATTERN.test(key) && tokens.hasEquals(start, tokenEnd))
  ) {
    return quote === '' ? source.lineEndAt(start) : source.holders.headerEndAt(start, quote);
  }
  let end = tokenEnd;
  if (tokens.isAuthorizationScheme(start, tokenEnd)) {
    end = source.scans.followingTokenAt(end)?.end ?? end;
  }
  const marker =
    tokens.isListMarker(start, tokenEnd) ||
    (tokens.isBareNumber(start, tokenEnd) && NUMBERED_LIST_KEY_PATTERN.test(key));
  if (WORD_LIST_KEY_PATTERN.test(key) && (marker || tokens.isFirstListedWord(start, tokenEnd))) {
    for (let listed = marker ? 0 : 1; listed < LONGEST_WORD_LIST; listed += 1) {
      const word = source.scans.followingWordAt(end);
      if (word === undefined) break;
      if (source.probes.assignmentAheadAt(word.end)) {
        let sensitive = source.wordKeySensitivity.get(word.start);
        if (sensitive === undefined) {
          const nameStart = Math.min(source.probes.afterKeyLead(word.start), word.end);
          const name = text.slice(nameStart, word.end);
          sensitive = isSensitiveContextKey(name) || isSensitiveContextKey(name, 'json-web-key');
          source.wordKeySensitivity.set(word.start, sensitive);
        }
        if (sensitive) break;
      }
      end = word.end;
    }
  }
  return source.holders.insideEndAt(start, end, quote);
};

interface AssignedValue {
  readonly end: number;
  readonly opening: string;
  readonly closing: string;
  readonly joinedKeyStart?: number;
}

const valueShape = (source: KeyedSource, found: KeyedValueStart): AssignedValue => {
  const { text, groups } = source;
  const { start, quote } = found;
  const first = text.charAt(start);
  if (GROUP_BRACE_OPENINGS.has(first) || first === ANGLE_MARKERS.open) {
    return { end: groups.afterFollowing(groups.endAt(start)), opening: '', closing: '' };
  }
  if (quote !== '') return source.quotedValueAt(start, quote);
  if (startsComment(text, start)) return { end: start, opening: '', closing: '' };
  return {
    end: groups.afterFollowing(unquotedValueEnd(source, found)),
    opening: '',
    closing: '',
  };
};

const assignedValue = (source: KeyedSource, found: KeyedValueStart): AssignedValue => {
  const { text } = source;
  const { start, quote, tokenEnd } = found;
  const { tokens } = source.scans;
  const placeholder =
    tokens.isUsagePlaceholder(start, tokenEnd) &&
    source.probes.followingGroupAt(tokenEnd) === undefined;
  if (tokens.isStructureCloseOnly(start, tokenEnd) || placeholder) {
    return { end: start, opening: '', closing: '' };
  }
  const shaped = valueShape(source, found);
  if (quote.endsWith('"') || quote.endsWith("'") || startsComment(text, start)) return shaped;
  return tokenEnd >= shaped.end && tokenEnd > start
    ? { end: tokenEnd, opening: '', closing: '' }
    : shaped;
};

const holdsNoValue = (value: AssignedValue, start: number): boolean =>
  value.end - start <= value.opening.length + value.closing.length;

const jsonWebKeyObjects = ({
  text,
  probes,
  work,
}: Pick<KeyedSource, 'text' | 'probes' | 'work'>): readonly Span[] => {
  work?.('modeledDetectorUnits', text.length);
  const keyMembers = jsonWebKeyMemberPositions(text, probes);
  work?.('selectedArraySlots', keyMembers.length);
  const objects: Span[] = [];
  const opened: { readonly start: number; holdsKey: boolean }[] = [];
  let quote = '';
  let member = 0;
  if (keyMembers.length === 0) return objects;
  work?.('modeledDetectorUnits', text.length);
  for (let index = 0; index < text.length; index += 1) {
    for (; (keyMembers[member] ?? text.length) <= index; member += 1) {
      const holder = opened.at(-1);
      if (holder === undefined) {
        work?.('selectedArraySlots', 1);
        return [{ start: 0, end: text.length }];
      }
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
      work?.('selectedArraySlots', 1);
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
  work?.('selectedArraySlots', objects.length);
  return objects;
};

const keyHolderAt = (source: KeyedSource): ((index: number) => ContextKeyHolder) => {
  const covers = forwardSpanCoverage(jsonWebKeyObjects(source));
  return (index) => (covers(index) ? 'json-web-key' : 'plain');
};

interface CandidateKey {
  readonly key: string;
  readonly holder: ContextKeyHolder;
}

const innerKeyResume = (
  text: string,
  value: AssignedValue,
  { end, innerKeyStart }: UnquotedToken,
): number => {
  if (value.opening !== '') return text.length;
  return innerKeyStart >= 0 && value.end <= end ? innerKeyStart : text.length;
};

const credentialStart = ({ text, scans }: KeyedSource, start: number, valueEnd: number): number => {
  const scheme = stickyMatch(AUTHORIZATION_SCHEME_AT_PATTERN, text, start)?.[0] ?? '';
  if (scheme === '') return text.length;
  const schemeEnd = start + scheme.length;
  const following = scans.followingTokenAt(schemeEnd);
  const credentialEnd = following?.end ?? schemeEnd;
  if (valueEnd > credentialEnd) return text.length;
  return following?.start ?? schemeEnd;
};

const stickyMatch = (sticky: RegExp, text: string, index: number): RegExpExecArray | null => {
  sticky.lastIndex = index;
  return sticky.exec(text);
};

const findSensitiveKeyEnd = (
  candidates: KeyedSource['candidates'],
  start: number,
  holder: ContextKeyHolder,
): number => {
  const flag = candidates.flagAt(start);
  if (flag !== undefined && isSensitiveContextKey(flag.key)) return flag.valueStart;
  const key = candidates.nestedAssignmentAt(start);
  if (key !== undefined && isSensitiveContextKey(key.key, holder)) return key.valueStart;
  return -1;
};

const sensitiveKeyEndLookup = (
  candidates: KeyedSource['candidates'],
): KeyedSource['sensitiveKeyEndAt'] => {
  const byHolder = { plain: new Map<number, number>(), 'json-web-key': new Map<number, number>() };
  return (start, holder) => {
    const ends = byHolder[holder];
    const known = ends.get(start);
    if (known !== undefined) return known;
    const end = findSensitiveKeyEnd(candidates, start, holder);
    ends.set(start, end);
    return end;
  };
};

interface KeyedValueContext {
  readonly holder: ContextKeyHolder;
  readonly holderOpening: HolderOpening | undefined;
  readonly redactedUpTo: number;
}

const keyedValue = (
  source: KeyedSource,
  found: KeyedValue,
  { holder, holderOpening, redactedUpTo }: KeyedValueContext,
): KeyedSpan | null => {
  source.work?.('recoveryCalls', 1);
  const { text } = source;
  const { start } = found;
  const quote = source.probes.openingQuoteAt(start);
  if (
    holderOpening !== undefined &&
    quote.length === holderOpening.width &&
    quote.at(-1) === holderOpening.delimiter
  ) {
    const closed = start + quote.length;
    const next = source.probes.afterHorizontalSpace(closed);
    if (matchesAt(NOTHING_AFTER_HOLDER_PATTERN, text, next)) return null;
    if (next > closed) {
      return keyedValue(
        source,
        { ...found, start: next },
        { holder, holderOpening: undefined, redactedUpTo },
      );
    }
  }
  const contentStart = start + quote.length;
  const innerKeyEnd = source.sensitiveKeyEndAt(contentStart, holder);
  if (innerKeyEnd > contentStart) {
    if (quote === '' || contentStart <= redactedUpTo) {
      return { span: { start: contentStart, end: innerKeyEnd }, resumeAt: start };
    }
    const quoted = source.quotedValueAt(start, quote);
    return {
      span: { start: contentStart, end: quoted.end - quoted.closing.length },
      resumeAt: start,
    };
  }
  const unquoted = source.scans.unquotedBoundsAt(start);
  const value = assignedValue(source, { ...found, quote, tokenEnd: unquoted.end });
  if (holdsNoValue(value, start)) return null;
  return {
    span: { start: start + value.opening.length, end: value.end - value.closing.length },
    resumeAt: Math.min(
      source.scans.trailingKeyStart(start, value),
      credentialStart(source, start, value.end),
      innerKeyResume(text, value, unquoted),
      value.joinedKeyStart ?? text.length,
    ),
  };
};

const keyedValueSpans = (
  source: KeyedSource,
  candidateAt: KeyCandidateAt,
  {
    keyOf = (found) => ({ key: found.key, holder: 'plain' }),
    startAtOrAfter,
  }: {
    readonly keyOf?: (found: CompoundKeyCandidate) => CandidateKey;
    readonly startAtOrAfter?: KeyCandidateStart;
  } = {},
): readonly Span[] => {
  const { text, work } = source;
  work?.('modeledDetectorUnits', text.length);
  const probe: KeyCandidateAt =
    work === undefined
      ? candidateAt
      : (start) => {
          work('candidateChecks', 1);
          return candidateAt(start);
        };
  return collectKeyedSpans(
    text.length,
    probe,
    (found, redactedUpTo) => {
      const { keyStart, valueStart, holderClosed } = found;
      const { key, holder } = keyOf(found);
      if (!isSensitiveContextKey(key, holder)) return null;
      return keyedValue(
        source,
        { keyStart, start: source.probes.operatorTailEnd(valueStart), key },
        {
          holder,
          holderOpening: holderClosed ? undefined : source.holders.openingBefore(keyStart),
          redactedUpTo,
        },
      );
    },
    startAtOrAfter,
  );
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
  const holderAt = keyHolderAt(source);
  return keyedValueSpans(source, source.candidates.assignmentAt, {
    keyOf: (found) => ({
      key: found.quotedKey ? found.key : withPrecedingWord(text, found.keyStart, found.key),
      holder: holderAt(found.keyStart),
    }),
  });
};

const sensitiveQuotedSpacedKeySpans = (source: KeyedSource): readonly Span[] =>
  keyedValueSpans(source, source.candidates.spacedAssignmentAt, {
    keyOf: (found) => ({ key: isSpacedSecretName(found.key) ? found.key : '', holder: 'plain' }),
    startAtOrAfter: source.quotedKeyStarts(),
  });

type ElementValueEnd = (name: string, valueStart: number) => number;

const elementValueEnds = (
  { unclosedElementEndAt }: Pick<KeyedSource, 'unclosedElementEndAt'>,
  tags: ElementTags,
): ElementValueEnd => {
  const nextClosingAtOrAfter = forwardPositionLookup(tags.closings);
  const nextOpeningAtOrAfter = forwardPositionLookup(tags.openings);
  return (name, valueStart) => {
    const closing = nextClosingAtOrAfter(name, valueStart);
    if (closing !== undefined) {
      const opening = nextOpeningAtOrAfter(name, valueStart);
      if (opening === undefined || opening > closing) return closing;
    }
    return unclosedElementEndAt(valueStart);
  };
};

const withoutPrefix = (name: string): string => name.slice(name.lastIndexOf(':') + 1);

const namesSecretElement = (name: string): boolean => isSensitiveContextKey(withoutPrefix(name));

const sensitiveElementSpans = (
  source: KeyedSource,
  tags: ElementTags,
  boundaries: StructuralBoundaries,
): readonly Span[] => {
  const { text } = source;
  const spans: Span[] = [];
  const endOfValue = elementValueEnds(source, tags);
  const tagBoundaries = forwardBoundaryWindows(boundaries);
  for (const { name, start, end } of tags.completeOpenings) {
    source.work?.('candidateChecks', 1);
    if (
      !namesSecretElement(name) &&
      !tagNamesSecret(text.slice(start, end), name, tagBoundaries(start, end), source.work)
    )
      continue;
    spans.push({ start: end, end: endOfValue(name, end) });
  }
  return spans;
};

interface ElementAttribute {
  readonly name: string;
  readonly value: Span;
}

const elementAttributes = (
  text: string,
  start: number,
  attributeValueAt: ElementAttributeValueAt,
  work: SanitizerWork | undefined,
): { attributes: readonly ElementAttribute[]; end: number } => {
  const attributes: ElementAttribute[] = [];
  let index = start;
  for (
    let prefix = scanAttributePrefix(text, index);
    prefix.end > index;
    prefix = scanAttributePrefix(text, index)
  ) {
    work?.('candidateChecks', 1);
    index = prefix.end;
    if (prefix.assignedName === undefined) continue;
    work?.('recoveryCalls', 1);
    const assigned = attributeValueAt(index);
    attributes.push({ name: prefix.assignedName, value: assigned.value });
    index = Math.max(assigned.end, index);
    if (!assigned.closed) break;
  }
  work?.('selectedArraySlots', attributes.length);
  return { attributes, end: index };
};

const namesSecret = ({ name, value }: ElementAttribute, text: string): boolean =>
  ATTRIBUTE_NAMING_KEY_PATTERN.test(withoutPrefix(name)) &&
  isSensitiveContextKey(text.slice(value.start, value.end));

const tagNamesSecret = (
  tag: string,
  name: string,
  boundaries: StructuralBoundaries,
  work: SanitizerWork | undefined,
): boolean => {
  work?.('modeledDetectorUnits', tag.length);
  const { quoteEndAt } = keyedValueProbes(tag);
  const quotedEnds = quotedValueEndLookups(tag.length, boundaries);
  const attributeValueAt = elementAttributeValueLookup(tag, quoteEndAt, quotedEnds.atWidth);
  return elementAttributes(tag, name.length + 1, attributeValueAt, work).attributes.some(
    (attribute) => namesSecret(attribute, tag),
  );
};

const secretTagSpans = (
  { text, attributeValueAt, work }: KeyedSource,
  { name, nameEnd }: ElementTagStart,
  endOfValue: ElementValueEnd,
): { readonly spans: readonly Span[]; readonly end: number } => {
  const { attributes, end } = elementAttributes(text, nameEnd, attributeValueAt, work);
  work?.('modeledDetectorUnits', end - nameEnd);
  const namedAttributes = new Set(attributes.filter((attribute) => namesSecret(attribute, text)));
  if (namedAttributes.size === 0 && !namesSecretElement(name)) return { spans: [], end };
  const spans = attributes
    .filter(
      (attribute) =>
        !namedAttributes.has(attribute) &&
        !DESCRIPTIVE_ATTRIBUTE_NAMES.has(attribute.name.toLowerCase()),
    )
    .map((attribute) => attribute.value);
  if (text.charAt(end) === ANGLE_MARKERS.close) {
    spans.push({ start: end + 1, end: endOfValue(name, end + 1) });
  }
  return { spans, end };
};

const sensitiveElementTagSpans = (source: KeyedSource, tags: ElementTags): readonly Span[] => {
  const spans: Span[] = [];
  let starts = tags.starts;
  for (let pass = 0; pass < NESTED_TAG_PASSES && starts.length > 0; pass += 1) {
    const endOfValue = elementValueEnds(source, tags);
    const inside: ElementTagStart[] = [];
    let scannedUpTo = 0;
    for (const tag of starts) {
      source.work?.('candidateChecks', 1);
      if (tag.start < scannedUpTo) {
        inside.push(tag);
        continue;
      }
      const scanned = secretTagSpans(source, tag, endOfValue);
      for (const span of scanned.spans) spans.push(span);
      scannedUpTo = scanned.end;
    }
    source.work?.('selectedArraySlots', inside.length);
    starts = inside;
  }
  return spans;
};

const sensitiveHeaderPairSpans = (source: KeyedSource): readonly Span[] =>
  keyedValueSpans(source, source.candidates.headerAt, {
    startAtOrAfter: source.quotedKeyStarts(),
  });

const sensitiveCallPairSpans = (source: KeyedSource): readonly Span[] =>
  keyedValueSpans(source, source.candidates.callAt);

const sensitiveFlagSpans = (source: KeyedSource): readonly Span[] =>
  keyedValueSpans(source, source.candidates.flagAt);

type WebTokenRun = { start: number; headerEnd: number; signatureEnd: number | null };

const webTokenFinder = (text: string, work: SanitizerWork | undefined) => {
  work?.('modeledDetectorUnits', text.length);
  const tokenRunEnd = characterRunEndLookup(text, (character) =>
    WEB_TOKEN_CHARACTER.test(character),
  );
  let known: WebTokenRun | undefined;
  const runFrom = (start: number): WebTokenRun => {
    if (known !== undefined && start >= known.start && start < known.headerEnd) return known;
    const headerEnd = tokenRunEnd(start);
    const payloadEnd = text.charAt(headerEnd) === '.' ? tokenRunEnd(headerEnd + 1) : -1;
    const signatureEnd =
      payloadEnd !== -1 && text.charAt(payloadEnd) === '.' ? tokenRunEnd(payloadEnd + 1) : -1;
    known = {
      start,
      headerEnd,
      signatureEnd:
        payloadEnd - headerEnd > 10 && signatureEnd - payloadEnd > 10 ? signatureEnd : null,
    };
    return known;
  };
  const starts = BASELINE_WEB_TOKEN_START_PATTERN;
  return (from: number): Span | null => {
    starts.lastIndex = from;
    for (let found = starts.exec(text); found !== null; found = starts.exec(text)) {
      work?.('candidateChecks', 1);
      const run = runFrom(found.index);
      if (run.headerEnd - found.index >= 13 && run.signatureEnd !== null) {
        return { start: found.index, end: run.signatureEnd };
      }
      starts.lastIndex = run.headerEnd;
    }
    return null;
  };
};

const baselineShapeSpans = (text: string, work: SanitizerWork | undefined): readonly Span[] => {
  const finders = [baselinePlainShapeFinder(text, work), webTokenFinder(text, work)];
  const pending: (Span | null | undefined)[] = [undefined, undefined];
  const spans: Span[] = [];
  let resumeAt = 0;
  for (;;) {
    let chosen: Span | null = null;
    finders.forEach((find, index) => {
      const known = pending[index];
      const span =
        known === undefined || (known !== null && known.start < resumeAt) ? find(resumeAt) : known;
      pending[index] = span;
      if (span !== null && (chosen === null || span.start < chosen.start)) chosen = span;
    });
    if (chosen === null) return spans;
    spans.push(chosen);
    resumeAt = (chosen as Span).end;
  }
};

const baselineAssignmentSpans = (
  text: string,
  work: SanitizerWork | undefined,
): readonly Span[] => {
  const spans: Span[] = [];
  for (const { key, start, end } of baselineAssignments(text, work)) {
    if (isSensitiveContextKey(key)) spans.push({ start, end });
  }
  return spans;
};

interface Rendering {
  readonly text: string;
  readonly pieces: readonly RenderedPiece[];
}

const renderText = (
  raw: string,
  removed: readonly Span[],
  work: SanitizerWork | undefined,
  pieces?: RenderedPiece[],
): string => {
  work?.('renderCalls', 1);
  if (removed.length === 0) return raw;
  work?.('renderSpanVisits', removed.length);
  const chunks: string[] = [];
  let length = 0;
  let rawAt = 0;
  for (const span of removed) {
    if (span.start > rawAt) {
      pieces?.push({ at: length, raw: { start: rawAt, end: span.start }, redacted: false });
      const part = raw.slice(rawAt, span.start);
      chunks.push(part);
      length += part.length;
    }
    pieces?.push({ at: length, raw: span, redacted: true });
    chunks.push(REDACTED_VALUE);
    length += REDACTED_VALUE.length;
    rawAt = span.end;
  }
  if (rawAt < raw.length) {
    pieces?.push({ at: length, raw: { start: rawAt, end: raw.length }, redacted: false });
    chunks.push(raw.slice(rawAt));
  }
  const text = chunks.join('');
  work?.('renderedUnits', text.length);
  const coordinateSlots = pieces?.length ?? 0;
  work?.('coordinateSlots', coordinateSlots);
  work?.('selectedArraySlots', coordinateSlots + chunks.length);
  return text;
};

const removedBy = (
  raw: string,
  passes: readonly ((text: string) => readonly Span[])[],
  work: SanitizerWork | undefined,
): readonly Span[] => {
  let removed: readonly Span[] = [];
  let rendering: Rendering | undefined;
  for (const pass of passes) {
    if (rendering === undefined) {
      const pieces: RenderedPiece[] = [];
      rendering = { text: renderText(raw, removed, work, pieces), pieces };
    }
    work?.('detectorStages', 1);
    work?.('detectorInputUnits', rendering.text.length);
    const spans = pass(rendering.text);
    work?.('discoveredSpans', spans.length);
    if (spans.length === 0) continue;
    const projected = projectSpans(spans, rendering.pieces, work);
    work?.('selectedArraySlots', removed.length + projected.length);
    removed = mergeSpans(removed.concat(projected), work);
    rendering = undefined;
  }
  return removed;
};

const sensitiveKeyedSpans = (
  text: string,
  scan: StructuralScan,
  work: SanitizerWork | undefined,
): readonly Span[] => {
  const probes = keyedValueProbes(text);
  const candidates = compoundKeyCandidates(text, probes);
  const sensitiveKeyEndAt = sensitiveKeyEndLookup(candidates);
  const boundaries = structuralBoundaries(text, scan);
  const quotedEnds = quotedValueEndLookups(text.length, boundaries);
  const lineEndAt = lineEndLookup(text);
  const source = {
    text,
    work,
    probes,
    candidates,
    quotedKeyStarts: () => quotedKeyStarts(text.length, boundaries),
    sensitiveKeyEndAt,
    scans: keyedValueScans(text, probes, (start) => sensitiveKeyEndAt(start, 'plain')),
    wordKeySensitivity: new Map<number, boolean>(),
    groups: groupRecovery(text.length, probes.followingGroupAt, boundaries),
    attributeValueAt: elementAttributeValueLookup(text, probes.quoteEndAt, quotedEnds.atWidth),
    unclosedElementEndAt: unclosedElementEndLookup(text),
    quotedValueAt: quotedValueRecovery(text, probes, quotedEnds.withOpening),
    holders: holderRecovery(text, probes, openingQuoteContextLookup(text), lineEndAt, boundaries),
    lineEndAt,
  };
  work?.('modeledDetectorUnits', text.length);
  const tags = scanElementTags(text, boundaries);
  if (work !== undefined) {
    let positions = 0;
    for (const offsets of tags.openings.values()) positions += offsets.length;
    for (const offsets of tags.closings.values()) positions += offsets.length;
    work('selectedArraySlots', tags.starts.length + tags.completeOpenings.length + positions);
  }
  return [
    ...sensitiveAssignmentSpans(source),
    ...sensitiveQuotedSpacedKeySpans(source),
    ...sensitiveElementSpans(source, tags, boundaries),
    ...sensitiveElementTagSpans(source, tags),
    ...sensitiveCallPairSpans(source),
    ...sensitiveHeaderPairSpans(source),
    ...sensitiveFlagSpans(source),
  ];
};

export const createErrorTextSanitizer = (scan: StructuralScan, work?: SanitizerWork) => {
  const recordScan: StructuralScan =
    work === undefined
      ? scan
      : (source) => {
          work(
            'structureInputUnits',
            typeof source === 'string' ? source.length : source.text.length,
          );
          const table = scan(source);
          work('selectedArraySlots', table.retainedSlots);
          return observeStructuralReads(table, work);
        };
  const baselinePasses = [
    (text: string) => baselineShapeSpans(text, work),
    (text: string) => baselineAssignmentSpans(text, work),
  ];
  const passes = [
    (text: string) => privateKeyBlockSpans(text, work),
    (text: string) => sensitiveKeyedSpans(text, recordScan, work),
    (text: string) => sensitiveValueSpans(text, work),
  ];
  return (text: string): string => {
    const baseline = removedBy(text, baselinePasses, work);
    const enhanced = removedBy(text, passes, work);
    work?.('selectedArraySlots', baseline.length + enhanced.length);
    return renderText(text, mergeSpans([...baseline, ...enhanced], work), work);
  };
};

export const sanitizeErrorText = createErrorTextSanitizer(scanStructuralBoundaries);
