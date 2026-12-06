import type { Span } from './span-coverage.js';
import type { SanitizerWork } from './sanitizer-work.js';

export interface RenderedPiece {
  readonly at: number;
  readonly raw: Span;
  readonly redacted: boolean;
}

const OFFSET_RADIX = 256;

const offsetDigit = (offset: number, place: number): number =>
  Math.floor(offset / place) % OFFSET_RADIX;

const orderByOffset = <Item>(
  items: readonly Item[],
  offsetOf: (item: Item) => number,
  work: SanitizerWork | undefined,
): readonly Item[] => {
  work?.('modeledOrderVisits', items.length);
  let ordered = true;
  let previous = 0;
  let largest = 0;
  for (const item of items) {
    const offset = offsetOf(item);
    if (offset < previous) ordered = false;
    largest = Math.max(largest, offset);
    previous = offset;
  }
  if (ordered) return items;

  let source = [...items];
  let target = new Array<Item>(source.length);
  const nextPosition = new Uint32Array(OFFSET_RADIX);
  work?.('selectedArraySlots', 2 * items.length + OFFSET_RADIX);
  for (let place = 1; place <= largest; place *= OFFSET_RADIX) {
    work?.('modeledOrderVisits', 2 * items.length + 2 * OFFSET_RADIX);
    nextPosition.fill(0);
    for (const item of source) {
      const digit = offsetDigit(offsetOf(item), place);
      nextPosition[digit] = (nextPosition[digit] ?? 0) + 1;
    }
    let next = 0;
    for (let digit = 0; digit < OFFSET_RADIX; digit += 1) {
      const count = nextPosition[digit] ?? 0;
      nextPosition[digit] = next;
      next += count;
    }
    for (const item of source) {
      const digit = offsetDigit(offsetOf(item), place);
      const index = nextPosition[digit] ?? 0;
      target[index] = item;
      nextPosition[digit] = index + 1;
    }
    [source, target] = [target, source];
  }
  return source;
};

export const mergeSpans = (spans: readonly Span[], work?: SanitizerWork): readonly Span[] => {
  work?.('mergeCalls', 1);
  work?.('mergeVisits', spans.length);
  const merged: Span[] = [];
  for (const span of orderByOffset(spans, ({ start }) => start, work)) {
    const { start, end } = span;
    const last = merged.at(-1);
    if (last !== undefined && start <= last.end) {
      merged[merged.length - 1] = { start: last.start, end: Math.max(last.end, end) };
    } else if (end > start) {
      merged.push(span);
    }
  }
  work?.('selectedArraySlots', merged.length);
  return merged;
};

export const projectSpans = (
  spans: readonly Span[],
  pieces: readonly RenderedPiece[],
  work?: SanitizerWork,
): readonly Span[] => {
  const first = pieces[0];
  if (first === undefined || spans.length === 0) return spans;

  const projected = spans.map(({ start, end }) => ({ start, end }));
  work?.('selectedArraySlots', projected.length);
  work?.('projectionVisits', projected.length);
  const projectBoundary = (boundary: keyof Span): void => {
    let piece = first;
    let nextIndex = 1;
    for (const span of orderByOffset(projected, (entry) => entry[boundary], work)) {
      const offset = span[boundary];
      const lookup = boundary === 'start' ? offset : offset - 1;
      for (; nextIndex < pieces.length; nextIndex += 1) {
        const candidate = pieces[nextIndex];
        if (candidate === undefined || candidate.at > lookup) {
          work?.('projectionVisits', 1);
          break;
        }
        piece = candidate;
      }
      span[boundary] = piece.redacted ? piece.raw[boundary] : piece.raw.start + (offset - piece.at);
    }
    work?.('projectionVisits', projected.length + nextIndex - 1);
  };
  projectBoundary('start');
  projectBoundary('end');
  return projected;
};
