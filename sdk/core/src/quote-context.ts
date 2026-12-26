const OPENING_BOUNDARY = /^[\s([{,:=<>]$/u;
const FORMAT_CHARACTER = /^\p{Cf}$/u;

type QuoteContextText = Pick<string, 'charAt' | 'charCodeAt' | 'slice'>;

export type OpeningQuoteContext = (quoteStart: number) => boolean;

const codePointBefore = (text: QuoteContextText, index: number): string => {
  const previous = text.charCodeAt(index - 1);
  if (previous >= 0xdc00 && previous <= 0xdfff) {
    const leading = text.charCodeAt(index - 2);
    if (leading >= 0xd800 && leading <= 0xdbff) return text.slice(index - 2, index);
  }
  return text.charAt(index - 1);
};

export const openingQuoteContextLookup = (text: QuoteContextText): OpeningQuoteContext => {
  let known: Map<number, boolean> | undefined;
  return (quoteStart) => {
    const cached = known?.get(quoteStart);
    if (cached !== undefined) return cached;

    let index = quoteStart;
    let opens = true;
    while (index > 0) {
      const character = codePointBefore(text, index);
      if (OPENING_BOUNDARY.test(character)) break;
      if (!FORMAT_CHARACTER.test(character)) {
        opens = false;
        break;
      }
      index -= character.length;
    }
    if (index < quoteStart) {
      known ??= new Map<number, boolean>();
      known.set(quoteStart, opens);
    }
    return opens;
  };
};
