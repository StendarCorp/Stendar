import { characterRunEndLookup } from './character-run-end.js';
import { isWhitespace } from './keyed-value-probes.js';
import { SECRET_FORMS, type SecretFormName } from './secret-forms.js';
import type { Span } from './span-coverage.js';

const BASE58_CHARACTER = /^[1-9A-HJ-NP-Za-km-z]$/i;
const HEX_CHARACTER = /^[0-9a-f]$/i;
const BEARER_CHARACTER = /^[A-Za-z0-9._~+/=-]$/i;
const URL_USER_CHARACTER = /^[^\s/?#@:]/;
const URL_PASSWORD_CHARACTER = /^[^\s/?#@]/;

const TOKEN_TAIL = /(\[[^\]]+\])\{([0-9]+)\}\1\*$/u;
const BLOCK_CONTENT = String.raw`(?:[\s\S]*?`;
const BLOCK_FALLBACK = String.raw`|[\s\S]*$)`;
const BLOCK_BOUNDARY = /^((-+)[A-Z]+ )(\[[^\]]+\])\*([A-Z ]+(?:\(\?:[A-Z ]+\)\?)?)\2$/u;

const tokenSyntax = ({ source }: RegExp) => {
  const tail = TOKEN_TAIL.exec(source);
  const [, characterClass, minimum] = tail ?? [];
  if (tail === null || characterClass === undefined || minimum === undefined) {
    throw new Error('Expected a secret form with a bounded prefix and a repeated token class');
  }
  return { prefix: source.slice(0, tail.index), characterClass, minimum: Number(minimum) };
};

const blockBoundary = (source: string) => {
  const [, marker, fence, labelClass, suffix] = BLOCK_BOUNDARY.exec(source) ?? [];
  if (
    marker === undefined ||
    fence === undefined ||
    labelClass === undefined ||
    suffix === undefined
  ) {
    throw new Error('Expected a fenced block boundary in the private-key secret form');
  }
  return {
    marker: new RegExp(marker, 'iy'),
    fence,
    labelClass,
    suffix: new RegExp(`${suffix}$`, 'i'),
    suffixWidth: suffix.length,
  };
};

const blockSyntax = ({ source }: RegExp) => {
  const middle = source.indexOf(BLOCK_CONTENT);
  if (middle < 0 || !source.endsWith(BLOCK_FALLBACK)) {
    throw new Error('Expected a fenced private-key block in the secret form table');
  }
  const opening = blockBoundary(source.slice(0, middle));
  const closing = blockBoundary(
    source.slice(middle + BLOCK_CONTENT.length, -BLOCK_FALLBACK.length),
  );
  if (opening.labelClass !== closing.labelClass) {
    throw new Error('Expected matching label classes at both ends of a private-key block');
  }
  return { opening, closing, label: new RegExp(`^${opening.labelClass}$`, 'i') };
};

const STENDAR_TOKEN = tokenSyntax(SECRET_FORMS.stendarSecret);
const TELEGRAM_TOKEN = tokenSyntax(SECRET_FORMS.telegramBotToken);
if (STENDAR_TOKEN.characterClass !== TELEGRAM_TOKEN.characterClass) {
  throw new Error('Expected variable-width secret forms to share one token character class');
}
const SECRET_TOKEN_CHARACTER = new RegExp(`^${STENDAR_TOKEN.characterClass}$`, 'i');
const PRIVATE_KEY_BLOCK = blockSyntax(SECRET_FORMS.privateKey);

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

  const variableToken = ({ prefix, minimum }: ReturnType<typeof tokenSyntax>): ShapeEndAt => {
    const pattern = new RegExp(prefix, 'iy');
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
    stendarSecret: variableToken(STENDAR_TOKEN),
    recoveryCode: fixedToken(SECRET_FORMS.recoveryCode),
    compactRecoveryCode: fixedToken(SECRET_FORMS.compactRecoveryCode),
    telegramBotToken: variableToken(TELEGRAM_TOKEN),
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
  const { opening, closing, label } = PRIVATE_KEY_BLOCK;
  const afterLabel = characterRunEndLookup(text, (character) => label.test(character));

  const boundaryEnd = (
    { marker, fence, suffix, suffixWidth }: ReturnType<typeof blockBoundary>,
    start: number,
  ): number | undefined => {
    if (text.charAt(start) !== fence.charAt(0)) return undefined;
    const labelStart = matchEndAt(text, marker, start);
    if (labelStart === undefined) return undefined;
    const labelEnd = afterLabel(labelStart);
    if (!text.startsWith(fence, labelEnd)) return undefined;
    const labelTail = text.slice(Math.max(labelStart, labelEnd - suffixWidth), labelEnd);
    return suffix.test(labelTail) ? labelEnd + fence.length : undefined;
  };

  return collectShapes(text.length, (start) => {
    const openEnd = boundaryEnd(opening, start);
    if (openEnd === undefined) return undefined;
    return nextShape(text.length, (at) => boundaryEnd(closing, at), openEnd)?.end ?? text.length;
  });
};
