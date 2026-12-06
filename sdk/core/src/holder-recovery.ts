import { characterRunStartLookup } from './character-run-end.js';
import {
  isHorizontalSpace,
  QUOTE_CHARACTER_SET,
  STRUCTURE_CLOSE_SET,
  type KeyedValueProbes,
} from './keyed-value-probes.js';
import { isLineBreak, type LineEndLookup } from './line-end.js';
import type { OpeningQuoteContext } from './quote-context.js';
import { quotedDelimiterLookup } from './quoted-value-end.js';
import type { StructuralBoundaries } from './structural-boundaries.js';

type HolderText = Pick<string, 'length' | 'charAt'>;
type HolderProbes = Pick<KeyedValueProbes, 'afterEscapes' | 'afterHorizontalSpace'>;

export interface HolderOpening {
  readonly delimiter: string;
  readonly width: number;
}

const collectUnescapedQuotes = (
  boundaries: StructuralBoundaries,
): ReadonlyMap<string, readonly number[]> => {
  const byQuote = new Map<string, number[]>();
  const rows = boundaries();
  for (let index = 0; index < rows.size; index += 1) {
    const character = rows.characterAt(index);
    const offset = rows.offsetAt(index);
    if (QUOTE_CHARACTER_SET.has(character) && (offset - rows.escapeStartAt(index)) % 2 === 0) {
      const known = byQuote.get(character);
      if (known === undefined) byQuote.set(character, [offset]);
      else known.push(offset);
    }
  }
  return byQuote;
};

export const holderRecovery = (
  text: HolderText,
  { afterEscapes, afterHorizontalSpace }: HolderProbes,
  opensAt: OpeningQuoteContext,
  lineEndAt: LineEndLookup,
  boundaries: StructuralBoundaries,
) => {
  const beforeHolderSpacing = characterRunStartLookup(
    text,
    (character) => character === '-' || isHorizontalSpace(character),
  );
  const beforeEscapes = characterRunStartLookup(text, (character) => character === '\\');
  let unescaped: ReadonlyMap<string, readonly number[]> | undefined;
  const regularQuotes = new Map<string, ReturnType<typeof quotedDelimiterLookup>>();
  const headerQuotes = new Map<string, ReturnType<typeof quotedDelimiterLookup>>();

  const headerClosesAt = (index: number): boolean => {
    const following = text.charAt(afterHorizontalSpace(index + 1));
    return (
      following === '' ||
      following === ',' ||
      isLineBreak(following) ||
      STRUCTURE_CLOSE_SET.has(following)
    );
  };

  const quoteLookup = (quote: string, header: boolean) => {
    const lookups = header ? headerQuotes : regularQuotes;
    const known = lookups.get(quote);
    if (known !== undefined) return known;
    const positions = (unescaped ??= collectUnescapedQuotes(boundaries)).get(quote) ?? [];
    const find = quotedDelimiterLookup(
      header ? positions.filter(headerClosesAt) : positions,
      text.length,
    );
    lookups.set(quote, find);
    return find;
  };

  const closingAt = (start: number, end: number, quote: string, header: boolean): number => {
    if (quote === '' || start >= end) return end;
    const first = afterEscapes(start);
    if (first >= end) return end;
    if (
      (first - start) % 2 === 0 &&
      text.charAt(first) === quote &&
      (!header || headerClosesAt(first))
    )
      return first;
    const closing = quoteLookup(quote, header)(first + 1);
    return Math.min(closing ?? end, end);
  };

  const quoteBefore = (keyStart: number): string => {
    const index = beforeHolderSpacing(keyStart) - 1;
    const quote = text.charAt(index);
    if (!QUOTE_CHARACTER_SET.has(quote) || text.charAt(index - 1) === '\\') return '';
    return opensAt(index) ? quote : '';
  };

  const openingBefore = (keyStart: number): HolderOpening | undefined => {
    const index = beforeHolderSpacing(keyStart) - 1;
    const delimiter = text.charAt(index);
    if (!QUOTE_CHARACTER_SET.has(delimiter)) return undefined;
    const opening = beforeEscapes(index);
    return opensAt(opening) ? { delimiter, width: index + 1 - opening } : undefined;
  };

  const insideEndAt = (start: number, end: number, quote: string): number =>
    closingAt(start, end, quote, false);
  const headerEndAt = (start: number, quote: string): number =>
    closingAt(start, lineEndAt(start), quote, true);
  return { quoteBefore, openingBefore, insideEndAt, headerEndAt };
};

export type HolderRecovery = ReturnType<typeof holderRecovery>;
