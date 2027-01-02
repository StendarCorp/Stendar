export const forwardPositionLookup = (positionsByName: ReadonlyMap<string, readonly number[]>) => {
  const nextIndexes = new Map<string, number>();
  return (name: string, from: number): number | undefined => {
    const positions = positionsByName.get(name);
    if (positions === undefined) return undefined;
    let index = nextIndexes.get(name) ?? 0;
    let position = positions[index];
    while (position !== undefined && position < from) {
      index += 1;
      position = positions[index];
    }
    nextIndexes.set(name, index);
    return position;
  };
};
