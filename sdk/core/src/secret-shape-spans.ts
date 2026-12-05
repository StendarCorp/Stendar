import { characterRunEndLookup } from './character-run-end.js';
import { isWhitespace } from './keyed-value-probes.js';
import {
  PRIVATE_KEY_FENCE,
  PRIVATE_KEY_LABEL_CLASS,
  PRIVATE_KEY_MAX_SUFFIX_WIDTH,
  PRIVATE_KEY_SUFFIX_SOURCE,
  SECRET_FORMS,
  SECRET_TOKEN_CHARACTER_CLASS,
  SECRET_TOKEN_PREFIXES,
  type SecretFormName,
} from './secret-form-registry.js';
import type { Span } from './span-coverage.js';

const BASE58_CHARACTER = /^[1-9A-HJ-NP-Za-km-z]$/i;
const HEX_CHARACTER = /^[0-9a-f]$/i;
const BEARER_CHARACTER = /^[A-Za-z0-9._~+/=-]$/i;
const SECRET_TOKEN_CHARACTER = new RegExp(`^${SECRET_TOKEN_CHARACTER_CLASS}$`, 'i');
const URL_USER_CHARACTER = /^[^\s/?#@:]/;
const URL_PASSWORD_CHARACTER = /^[^\s/?#@]/;
const PRIVATE_KEY_LABEL_CHARACTER = new RegExp(`^${PRIVATE_KEY_LABEL_CLASS}$`, 'i');
const PRIVATE_KEY_SUFFIX = new RegExp(`${PRIVATE_KEY_SUFFIX_SOURCE}$`, 'i');

type ShapeEndAt = (start: number) => number | undefined;
type TokenFormName = Exclude<SecretFormName, 'privateKey'>;

const tokenFormNames = Object.keys(SECRET_FORMS).filter(
  (name): name is TokenFormName => name !== 'privateKey' && Object.hasOwn(SECRET_FORMS, name),
);

const matchEndAt = (text: string, pattern: RegExp, start: number): number | undefined => {
  pattern.lastIndex = start;
  return pattern.test(text) ? pattern.lastIndex : undefined;
};

const nextShape = (length: number, endAt: ShapeEndAt, from: number): Span | null => {
  for (let start = from; start < length; start += 1) {
    const end = endAt(start);
    if (end !== undefined) return { start, end };
  }
  return null;
};

const collectShapes = (length: number, endAt: ShapeEndAt): readonly Span[] => {
  const spans: Span[] = [];
  let from = 0;
  for (
    let span = nextShape(length, endAt, from);
    span !== null;
    span = nextShape(length, endAt, from)
  ) {
    spans.push(span);
    from = span.end;
  }
  return spans;
};

const sharedShapeEnds = (text: string, baseline: boolean): ShapeEndAt => {
  const base58End = characterRunEndLookup(text, (character) => BASE58_CHARACTER.test(character));
  const hexEnd = characterRunEndLookup(text, (character) => HEX_CHARACTER.test(character));
  const hexPrefix = /0x/iy;
  return (start) => {
    const first = text.charAt(start);
    if (BASE58_CHARACTER.test(first)) {
      const end = base58End(start);
      if (end - start >= 86) return baseline ? Math.min(start + 88, end) : end;
    }
    const prefixEnd = first === '0' ? matchEndAt(text, hexPrefix, start) : undefined;
    if (prefixEnd === undefined) return undefined;
    const end = hexEnd(prefixEnd);
    if (end - prefixEnd < 64) return undefined;
    return baseline ? prefixEnd + 64 : end;
  };
};

export const baselinePlainShapeFinder = (text: string) => {
  const shared = sharedShapeEnds(text, true);
  const afterWhitespace = characterRunEndLookup(text, isWhitespace);
  const afterBearer = characterRunEndLookup(text, (character) => BEARER_CHARACTER.test(character));
  const bearer = /bearer/iy;

  const endAt: ShapeEndAt = (start) => {
    const common = shared(start);
    if (common !== undefined) return common;
    const prefixEnd = matchEndAt(text, bearer, start);
    if (prefixEnd === undefined) return undefined;
    const body = afterWhitespace(prefixEnd);
    if (body === prefixEnd) return undefined;
    const end = afterBearer(body);
    return end - body >= 16 ? end : undefined;
  };

  return (from: number): Span | null => nextShape(text.length, endAt, from);
};

export const sensitiveValueSpans = (text: string): readonly Span[] => {
  const shared = sharedShapeEnds(text, false);
  const afterToken = characterRunEndLookup(text, (character) =>
    SECRET_TOKEN_CHARACTER.test(character),
  );
  const afterUser = characterRunEndLookup(text, (character) => URL_USER_CHARACTER.test(character));
  const afterPassword = characterRunEndLookup(text, (character) =>
    URL_PASSWORD_CHARACTER.test(character),
  );

  const variableToken = ({
    source,
    minimum,
  }: (typeof SECRET_TOKEN_PREFIXES)[keyof typeof SECRET_TOKEN_PREFIXES]): ShapeEndAt => {
    const pattern = new RegExp(source, 'iy');
    return (start) => {
      const prefixEnd = matchEndAt(text, pattern, start);
      if (prefixEnd === undefined) return undefined;
      const end = afterToken(prefixEnd);
      return end - prefixEnd >= minimum ? end : undefined;
    };
  };

  const fixedToken = (form: RegExp): ShapeEndAt => {
    const pattern = new RegExp(form.source, 'iy');
    return (start) => matchEndAt(text, pattern, start);
  };

  const detectorByForm = {
    stendarSecret: variableToken(SECRET_TOKEN_PREFIXES.stendarSecret),
    recoveryCode: fixedToken(SECRET_FORMS.recoveryCode),
    compactRecoveryCode: fixedToken(SECRET_FORMS.compactRecoveryCode),
    telegramBotToken: variableToken(SECRET_TOKEN_PREFIXES.telegramBotToken),
  } satisfies Record<TokenFormName, ShapeEndAt>;
  const detectors = tokenFormNames.map((name) => detectorByForm[name]);

  const urlPasswordEndAt: ShapeEndAt = (start) => {
    if (
      text.charAt(start - 1) !== '/' ||
      text.charAt(start - 2) !== '/' ||
      text.charAt(start - 3) !== ':'
    )
      return undefined;
    const colon = afterUser(start);
    if (text.charAt(colon) !== ':') return undefined;
    const end = afterPassword(colon + 1);
    return end > colon + 1 && text.charAt(end) === '@' ? end : undefined;
  };

  return collectShapes(text.length, (start) => {
    const common = shared(start);
    if (common !== undefined) return common;
    for (const detector of detectors) {
      const end = detector(start);
      if (end !== undefined) return end;
    }
    return urlPasswordEndAt(start);
  });
};

export const privateKeyBlockSpans = (text: string): readonly Span[] => {
  const opening = new RegExp(`${PRIVATE_KEY_FENCE}BEGIN `, 'iy');
  const closing = new RegExp(`${PRIVATE_KEY_FENCE}END `, 'iy');
  const afterLabel = characterRunEndLookup(text, (character) =>
    PRIVATE_KEY_LABEL_CHARACTER.test(character),
  );

  const boundaryEnd = (marker: RegExp, start: number): number | undefined => {
    if (text.charAt(start) !== '-') return undefined;
    const labelStart = matchEndAt(text, marker, start);
    if (labelStart === undefined) return undefined;
    const labelEnd = afterLabel(labelStart);
    if (!text.startsWith(PRIVATE_KEY_FENCE, labelEnd)) return undefined;
    const suffix = text.slice(
      Math.max(labelStart, labelEnd - PRIVATE_KEY_MAX_SUFFIX_WIDTH),
      labelEnd,
    );
    return PRIVATE_KEY_SUFFIX.test(suffix) ? labelEnd + PRIVATE_KEY_FENCE.length : undefined;
  };

  return collectShapes(text.length, (start) => {
    const openEnd = boundaryEnd(opening, start);
    if (openEnd === undefined) return undefined;
    return nextShape(text.length, (at) => boundaryEnd(closing, at), openEnd)?.end ?? text.length;
  });
};
