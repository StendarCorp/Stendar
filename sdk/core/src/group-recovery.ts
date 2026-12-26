import {
  ANGLE_MARKERS,
  GROUP_BRACE_CHARACTERS,
  GROUP_BRACE_OPENINGS,
  QUOTE_CHARACTER_SET,
  type KeyedValueProbes,
} from './keyed-value-probes.js';
import type { StructuralBoundaries, StructuralBoundaryTable } from './structural-boundaries.js';

const closingBraces: ReadonlySet<string> = new Set(GROUP_BRACE_CHARACTERS.close);
const indexGroupEnds = (
  length: number,
  events: StructuralBoundaryTable,
): ReadonlyMap<number, number> => {
  const noClose = events.size;
  const outsideClose: number[] = [];
  const nextUnescapedQuote = new Map<string, number>();
  const ends = new Map<number, number>();
  let angleEnd = length;
  for (let index = events.size - 1; index >= 0; index -= 1) {
    const offset = events.offsetAt(index);
    const character = events.characterAt(index);
    let close = outsideClose[index + 1] ?? noClose;
    if (character === ANGLE_MARKERS.close) angleEnd = offset + 1;
    else if (character === ANGLE_MARKERS.open) ends.set(offset, angleEnd);
    else if (closingBraces.has(character)) close = index;
    else if (GROUP_BRACE_OPENINGS.has(character)) {
      ends.set(offset, close === noClose ? length : events.offsetAt(close) + 1);
      close = outsideClose[close + 1] ?? noClose;
    } else if (QUOTE_CHARACTER_SET.has(character)) {
      const closing = nextUnescapedQuote.get(character) ?? noClose;
      close = outsideClose[closing + 1] ?? noClose;
      if ((offset - events.escapeStartAt(index)) % 2 === 0)
        nextUnescapedQuote.set(character, index);
    }
    outsideClose[index] = close;
  }
  return ends;
};

export const groupRecovery = (
  length: number,
  followingGroupAt: KeyedValueProbes['followingGroupAt'],
  boundaries: StructuralBoundaries,
) => {
  let ends: ReadonlyMap<number, number> | undefined;
  const followed = new Map<number, number>();

  const endAt = (start: number): number =>
    (ends ??= indexGroupEnds(length, boundaries())).get(start) ?? length;

  const afterFollowing = (initialEnd: number): number => {
    const traversed: number[] = [];
    let end = initialEnd;
    for (let group = followingGroupAt(end); group !== undefined; group = followingGroupAt(end)) {
      const known = followed.get(group);
      if (known !== undefined) {
        end = known;
        break;
      }
      traversed.push(group);
      end = endAt(group);
    }
    for (const group of traversed) followed.set(group, end);
    return end;
  };

  return { endAt, afterFollowing };
};

export type GroupRecovery = ReturnType<typeof groupRecovery>;
