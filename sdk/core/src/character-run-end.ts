type CharacterText = Pick<string, 'length' | 'charAt'>;

const BLOCK_LENGTH = 64;

export const characterRunEndLookup = (
  text: CharacterText,
  accepts: (character: string, index: number) => boolean,
) => {
  let blockEnds: Map<number, number> | undefined;
  let lastStart = Number.POSITIVE_INFINITY;
  let lastEnd = -1;
  const firstOutsideRun = (start: number, end: number): number | undefined => {
    for (let index = start; index < end; index += 1) {
      if (!accepts(text.charAt(index), index)) return index;
    }
    return undefined;
  };

  const scanEnd = (start: number): number => {
    const firstFullBlock = Math.min(text.length, start - (start % BLOCK_LENGTH) + BLOCK_LENGTH);
    const withinFirstBlock = firstOutsideRun(start, firstFullBlock);
    if (withinFirstBlock !== undefined) return withinFirstBlock;

    let end = text.length;
    let block = firstFullBlock;
    for (; block < text.length; block += BLOCK_LENGTH) {
      const known = blockEnds?.get(block);
      if (known !== undefined) {
        end = known;
        break;
      }
      const found = firstOutsideRun(block, Math.min(text.length, block + BLOCK_LENGTH));
      if (found !== undefined) {
        end = found;
        blockEnds ??= new Map<number, number>();
        blockEnds.set(block, end);
        break;
      }
    }
    if (firstFullBlock < block) {
      blockEnds ??= new Map<number, number>();
      for (let scanned = firstFullBlock; scanned < block; scanned += BLOCK_LENGTH) {
        blockEnds.set(scanned, end);
      }
    }
    return end;
  };

  return (start: number): number => {
    if (start >= lastStart && start <= lastEnd) return lastEnd;
    lastStart = start;
    lastEnd = scanEnd(start);
    return lastEnd;
  };
};

export const characterRunStartLookup = (
  text: CharacterText,
  accepts: (character: string) => boolean,
) => {
  const endInReverse = characterRunEndLookup(
    { length: text.length, charAt: (index) => text.charAt(text.length - index - 1) },
    accepts,
  );
  return (end: number): number => text.length - endInReverse(text.length - end);
};

const HIGH_SURROGATE = /^[\ud800-\udbff]$/u;
const LOW_SURROGATE = /^[\udc00-\udfff]$/u;

export const codePointRunEndLookup = (
  text: CharacterText & Pick<string, 'slice'>,
  accepts: (character: string) => boolean,
) => {
  const endAt = characterRunEndLookup(text, (character, index) => {
    if (HIGH_SURROGATE.test(character) && LOW_SURROGATE.test(text.charAt(index + 1))) {
      return accepts(text.slice(index, index + 2));
    }
    if (LOW_SURROGATE.test(character) && HIGH_SURROGATE.test(text.charAt(index - 1))) {
      return accepts(text.slice(index - 1, index + 1));
    }
    return accepts(character);
  });
  return (start: number): number => {
    const character = text.charAt(start);
    if (LOW_SURROGATE.test(character) && HIGH_SURROGATE.test(text.charAt(start - 1))) {
      return accepts(character) ? endAt(start + 1) : start;
    }
    return endAt(start);
  };
};
