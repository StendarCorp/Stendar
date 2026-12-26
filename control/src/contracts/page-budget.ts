import { Buffer } from 'node:buffer';
export const fitPageToBytes = <Item, Position>(input: {
  readonly items: readonly Item[];
  readonly nextPosition: Position | null;
  readonly positionOf: (item: Item) => Position;
  readonly encode: (items: readonly Item[], continuation: Position | null) => unknown;
  readonly byteBudget: number;
}): { readonly items: Item[]; readonly continuation: Position | null } => {
  const encodedBytes = (count: number, continuation: Position | null): number =>
    Buffer.byteLength(JSON.stringify(input.encode(input.items.slice(0, count), continuation)));
  let count = input.items.length;
  let continuation = input.nextPosition;
  while (count > 1 && encodedBytes(count, continuation) > input.byteBudget) {
    count -= 1;
    const last = input.items[count - 1];
    continuation = last === undefined ? null : input.positionOf(last);
  }
  return { items: input.items.slice(0, count), continuation };
};
