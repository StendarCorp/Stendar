export type WrapModel = (row: string, columns: number) => number;

export const delayedWrapRows: WrapModel = (row, columns) =>
  Math.max(1, Math.ceil(row.length / columns));

export const immediateWrapRows: WrapModel = (row, columns) => Math.floor(row.length / columns) + 1;
