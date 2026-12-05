import { QUOTE_CHARACTER_SET, type KeyedValueProbes } from './keyed-value-probes.js';

type GroupText = Pick<string, 'length' | 'charAt'>;

interface GroupEvent {
  readonly offset: number;
  readonly character: string;
  readonly escaped: boolean;
}

const openingBraces = new Set(['{', '[']);
const closingBraces = new Set(['}', ']']);
const groupCharacters = new Set([...openingBraces, ...closingBraces, '<', '>']);

const collectGroupEvents = (text: GroupText): readonly GroupEvent[] => {
  const events: GroupEvent[] = [];
  let escaped = false;
  for (let offset = 0; offset < text.length; offset += 1) {
    const character = text.charAt(offset);
    if (character === '\\') {
      escaped = !escaped;
      continue;
    }
    if (groupCharacters.has(character) || QUOTE_CHARACTER_SET.has(character)) {
      events.push({ offset, character, escaped });
    }
    escaped = false;
  }
  return events;
};

const indexGroupEnds = (text: GroupText): ReadonlyMap<number, number> => {
  const events = collectGroupEvents(text);
  const noClose = events.length;
  const outsideClose: number[] = [];
  const nextUnescapedQuote = new Map<string, number>();
  const ends = new Map<number, number>();
  let angleEnd = text.length;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event === undefined) continue;
    const { offset, character, escaped } = event;
    let close = outsideClose[index + 1] ?? noClose;
    if (character === '>') angleEnd = offset + 1;
    else if (character === '<') ends.set(offset, angleEnd);
    else if (closingBraces.has(character)) close = index;
    else if (openingBraces.has(character)) {
      const closing = events[close];
      ends.set(offset, closing === undefined ? text.length : closing.offset + 1);
      close = outsideClose[close + 1] ?? noClose;
    } else {
      const closing = nextUnescapedQuote.get(character) ?? noClose;
      close = outsideClose[closing + 1] ?? noClose;
      if (!escaped) nextUnescapedQuote.set(character, index);
    }
    outsideClose[index] = close;
  }
  return ends;
};

export const groupRecovery = (
  text: GroupText,
  followingGroupAt: KeyedValueProbes['followingGroupAt'],
) => {
  let ends: ReadonlyMap<number, number> | undefined;
  const followed = new Map<number, number>();

  const endAt = (start: number): number =>
    (ends ??= indexGroupEnds(text)).get(start) ?? text.length;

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
