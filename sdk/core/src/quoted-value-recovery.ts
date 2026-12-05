import type { KeyedValueProbes } from './keyed-value-probes.js';
import type { QuotedValueEnd } from './quoted-value-end.js';

interface QuoteTail {
  readonly end: number;
  readonly closingCharacter: string;
  readonly joinedKeyStart: number;
}

type QuoteProbes = Pick<
  KeyedValueProbes,
  'continuedQuoteAt' | 'openingQuoteAt' | 'assignmentAheadAt'
>;

const continuedTailLookup = (textLength: number, probes: QuoteProbes, endAt: QuotedValueEnd) => {
  const tails = new Map<number, QuoteTail>();
  return (firstSegment: number): QuoteTail => {
    const traversed: number[] = [];
    let segment = firstSegment;
    let tail: QuoteTail;
    for (;;) {
      const known = tails.get(segment);
      if (known !== undefined) {
        tail = known;
        break;
      }
      traversed.push(segment);
      const opening = probes.openingQuoteAt(segment);
      const end = endAt(segment, opening);
      const assignmentFollows = probes.assignmentAheadAt(end);
      const next = assignmentFollows ? undefined : probes.continuedQuoteAt(end);
      if (next === undefined) {
        tail = {
          end,
          closingCharacter: opening.charAt(opening.length - 1),
          joinedKeyStart: assignmentFollows ? segment : textLength,
        };
        break;
      }
      segment = next;
    }
    for (const start of traversed) tails.set(start, tail);
    return tail;
  };
};

export const quotedValueRecovery = (
  text: Pick<string, 'length' | 'charAt'>,
  probes: QuoteProbes,
  endAt: QuotedValueEnd,
) => {
  const tailAt = continuedTailLookup(text.length, probes, endAt);

  return (start: number, quote: string) => {
    const firstEnd = endAt(start, quote);
    const next = probes.continuedQuoteAt(firstEnd);
    const tail = next === undefined ? undefined : tailAt(next);
    const end = tail?.end ?? firstEnd;
    const finalQuote = tail?.closingCharacter ?? quote.charAt(quote.length - 1);
    const closed = end - start > quote.length && text.charAt(end - 1) === finalQuote;
    return {
      end,
      opening: quote,
      closing: closed ? quote : '',
      joinedKeyStart: tail?.joinedKeyStart ?? text.length,
    };
  };
};

export type QuotedValueRecovery = ReturnType<typeof quotedValueRecovery>;
