import { characterRunEndLookup } from './character-run-end.js';
import { isWhitespace } from './keyed-value-probes.js';
import type { SanitizerWork } from './sanitizer-work.js';
import { SECRET_FORMS, type SecretFormName } from './secret-forms.js';
import type { Span } from './span-coverage.js';

const BASE58_CHARACTER_CLASS = '[1-9A-HJ-NP-Za-km-z]';
const BASE58_CHARACTER = new RegExp(`^${BASE58_CHARACTER_CLASS}$`, 'i');
const BASE58_MINIMUM = 86;
const HEX_CHARACTER = /^[0-9a-f]$/i;
const HEX_PREFIX = '0x';
const BEARER_PREFIX = 'bearer';
const BEARER_CHARACTER = /^[A-Za-z0-9._~+/=-]$/i;
const URL_AUTHORITY_PREFIX = '://';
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
type ShapeFinder = (from: number) => Span | null;
type TokenFormName = Exclude<SecretFormName, 'privateKey'>;

const tokenFormNames = Object.keys(SECRET_FORMS).filter(
  (name): name is TokenFormName => name !== 'privateKey' && Object.hasOwn(SECRET_FORMS, name),
);

type TokenProbe = { readonly prefix: string } | ReturnType<typeof tokenSyntax>;
const tokenProbeByForm = {
  stendarSecret: STENDAR_TOKEN,
  recoveryCode: { prefix: SECRET_FORMS.recoveryCode.source },
  compactRecoveryCode: { prefix: SECRET_FORMS.compactRecoveryCode.source },
  telegramBotToken: TELEGRAM_TOKEN,
} satisfies Record<TokenFormName, TokenProbe>;
const sharedStarts = [`${BASE58_CHARACTER_CLASS}{${BASE58_MINIMUM}}`, HEX_PREFIX];
const baselineStarts = [...sharedStarts, BEARER_PREFIX].join('|');
const sensitiveStarts = [
  ...sharedStarts,
  ...tokenFormNames.map((name) => tokenProbeByForm[name].prefix),
  String.raw`(?<=${URL_AUTHORITY_PREFIX})[\s\S]`,
].join('|');

const matchEndAt = (text: string, pattern: RegExp, start: number): number | undefined => {
  pattern.lastIndex = start;
  return pattern.test(text) ? pattern.lastIndex : undefined;
};

const shapeFinder = (
  text: string,
  candidateSource: string,
  endAt: ShapeEndAt,
  work: SanitizerWork | undefined,
): ShapeFinder => {
  const candidates = new RegExp(candidateSource, 'gi');
  return (from) => {
    candidates.lastIndex = from;
    for (
      let candidate = candidates.exec(text);
      candidate !== null;
      candidate = candidates.exec(text)
    ) {
      work?.('candidateChecks', 1);
      const { index: start } = candidate;
      const end = endAt(start);
      if (end !== undefined) return { start, end };
      candidates.lastIndex = start + 1;
    }
    return null;
  };
};

const collectShapes = (find: ShapeFinder): readonly Span[] => {
  const spans: Span[] = [];
  for (let span = find(0); span !== null; span = find(span.end)) {
    spans.push(span);
  }
  return spans;
};

const sharedShapeEnds = (text: string, baseline: boolean): ShapeEndAt => {
  const base58End = characterRunEndLookup(text, (character) => BASE58_CHARACTER.test(character));
  const hexEnd = characterRunEndLookup(text, (character) => HEX_CHARACTER.test(character));
  const hexPrefix = new RegExp(HEX_PREFIX, 'iy');
  return (start) => {
    const first = text.charAt(start);
    if (BASE58_CHARACTER.test(first)) {
      const end = base58End(start);
      if (end - start >= BASE58_MINIMUM) return baseline ? Math.min(start + 88, end) : end;
    }
    const prefixEnd = first === '0' ? matchEndAt(text, hexPrefix, start) : undefined;
    if (prefixEnd === undefined) return undefined;
    const end = hexEnd(prefixEnd);
    if (end - prefixEnd < 64) return undefined;
    return baseline ? prefixEnd + 64 : end;
  };
};

export const baselinePlainShapeFinder = (text: string, work?: SanitizerWork) => {
  work?.('modeledDetectorUnits', text.length);
  const shared = sharedShapeEnds(text, true);
  const afterWhitespace = characterRunEndLookup(text, isWhitespace);
  const afterBearer = characterRunEndLookup(text, (character) => BEARER_CHARACTER.test(character));
  const bearer = new RegExp(BEARER_PREFIX, 'iy');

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

  return shapeFinder(text, baselineStarts, endAt, work);
};

export const sensitiveValueSpans = (text: string, work?: SanitizerWork): readonly Span[] => {
  work?.('modeledDetectorUnits', text.length);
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

  const fixedToken = (source: string): ShapeEndAt => {
    const pattern = new RegExp(source, 'iy');
    return (start) => matchEndAt(text, pattern, start);
  };

  const detectors = tokenFormNames.map((name) => {
    const form = tokenProbeByForm[name];
    return 'minimum' in form ? variableToken(form) : fixedToken(form.prefix);
  });

  const urlPasswordEndAt: ShapeEndAt = (start) => {
    const prefixStart = start - URL_AUTHORITY_PREFIX.length;
    if (prefixStart < 0 || !text.startsWith(URL_AUTHORITY_PREFIX, prefixStart)) return undefined;
    const colon = afterUser(start);
    if (text.charAt(colon) !== ':') return undefined;
    const end = afterPassword(colon + 1);
    return end > colon + 1 && text.charAt(end) === '@' ? end : undefined;
  };

  return collectShapes(
    shapeFinder(
      text,
      sensitiveStarts,
      (start) => {
        const common = shared(start);
        if (common !== undefined) return common;
        for (const detector of detectors) {
          const end = detector(start);
          if (end !== undefined) return end;
        }
        return urlPasswordEndAt(start);
      },
      work,
    ),
  );
};

export const privateKeyBlockSpans = (text: string, work?: SanitizerWork): readonly Span[] => {
  work?.('modeledDetectorUnits', 2 * text.length);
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

  const findClosing = shapeFinder(
    text,
    closing.marker.source,
    (start) => boundaryEnd(closing, start),
    work,
  );
  return collectShapes(
    shapeFinder(
      text,
      opening.marker.source,
      (start) => {
        const openEnd = boundaryEnd(opening, start);
        if (openEnd === undefined) return undefined;
        return findClosing(openEnd)?.end ?? text.length;
      },
      work,
    ),
  );
};
