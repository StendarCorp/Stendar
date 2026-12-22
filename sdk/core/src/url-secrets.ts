export interface Span {
  readonly start: number;
  readonly end: number;
}

const URL_AFTER_SCHEME_PATTERN = /(?<!file):\\*\/\\*\/([^\s"'`<>]*)/gi;
const URL_AUTHORITY_PATTERN = /^(?:([^/?#@\\]*)@)?[^/?#\\]*/;
const URL_PART_PATTERN = /[\w~%+$-](?:[\w.~%+$:!*-]*[\w~%+$-])?/g;
const UUID_PATTERN = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/i;
const CHAIN_ADDRESS_PATTERN = /^0x[0-9a-f]{40}$/i;
const WORDS_PATTERN =
  /^(?:[0-9]*|[0-9]{0,4}(?:[A-Z]+|[a-z]*(?:[A-Z]{1,8}[a-z]{2}[a-z]*)*[A-Z]{0,8})[0-9]{0,4})$/;
const SHORTEST_KEY = 16;
const SHORTEST_AVERAGE_WORD = 5;

const isWords = (piece: string): boolean => {
  if (CHAIN_ADDRESS_PATTERN.test(piece)) return true;
  if (!WORDS_PATTERN.test(piece)) return false;
  const capitalized = piece.match(/[A-Z]+/g)?.length ?? 0;
  return capitalized <= 1 || capitalized * SHORTEST_AVERAGE_WORD <= piece.length;
};

const isKeyShaped = (part: string): boolean => {
  if (part.length < SHORTEST_KEY) return false;
  if (UUID_PATTERN.test(part)) return true;
  let characters = 0;
  let unreadable = 0;
  for (const piece of part.split(/[^A-Za-z0-9]+/)) {
    characters += piece.length;
    if (!isWords(piece)) unreadable += piece.length;
  }
  return unreadable >= SHORTEST_KEY || (characters >= SHORTEST_KEY && unreadable * 2 > characters);
};

const keyShapedParts = (text: string, offset: number): readonly Span[] =>
  Array.from(text.matchAll(URL_PART_PATTERN))
    .filter(([part]) => isKeyShaped(part))
    .map((found) => ({
      start: offset + found.index,
      end: offset + found.index + found[0].length,
    }));

export const urlKeySpans = (text: string): readonly Span[] =>
  Array.from(text.matchAll(URL_AFTER_SCHEME_PATTERN)).flatMap((found) => {
    const afterScheme = found[1] ?? '';
    const start = found.index + found[0].length - afterScheme.length;
    const authority = URL_AUTHORITY_PATTERN.exec(afterScheme);
    const afterHost = authority?.[0].length ?? 0;
    return [
      ...keyShapedParts(authority?.[1] ?? '', start),
      ...keyShapedParts(afterScheme.slice(afterHost), start + afterHost),
    ];
  });
