export type Judgement = 'narrows' | 'unchanged' | 'widens' | 'unknown';

export type Order<T> = (before: T, after: T) => Judgement;

export type FieldOrders<T> = { readonly [K in keyof T]-?: Order<T[K]> };

const combineJudgements = (judgements: readonly Judgement[]): Judgement => {
  if (judgements.includes('widens')) return 'widens';
  if (judgements.includes('unknown')) return 'unknown';
  return judgements.includes('narrows') ? 'narrows' : 'unchanged';
};

export const fieldsOrder =
  <T extends object>(orders: FieldOrders<T>): Order<T> =>
  (before, after) => {
    const judgements: Judgement[] = [];
    for (const key in orders) judgements.push(orders[key](before[key], after[key]));
    return combineJudgements(judgements);
  };

export const rankOrder =
  <T>(rank: (value: T) => number): Order<T> =>
  (before, after) => {
    const earlier = rank(before);
    const later = rank(after);
    if (Number.isNaN(earlier) || Number.isNaN(later)) return 'unknown';
    if (later > earlier) return 'widens';
    return later < earlier ? 'narrows' : 'unchanged';
  };

export const decidesDirectly = (judgement: Judgement): boolean =>
  judgement === 'narrows' || judgement === 'unchanged';
