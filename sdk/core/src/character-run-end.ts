type CharacterText = Pick<string, 'length' | 'charAt'>;

const BLOCK_LENGTH = 64;

export const characterRunEndLookup = (
  text: CharacterText,
  accepts: (character: string) => boolean,
) => {
  let blockEnds: Map<number, number> | undefined;
  const firstOutsideRun = (start: number, end: number): number | undefined => {
    for (let index = start; index < end; index += 1) {
      if (!accepts(text.charAt(index))) return index;
    }
    return undefined;
  };

  return (start: number): number => {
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
};
