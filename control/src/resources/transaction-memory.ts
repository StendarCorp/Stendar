import type { TransactionContext } from './index.js';

const rollbacks = new WeakMap<TransactionContext, number>();

const rollbacksOf = (context: TransactionContext): number => rollbacks.get(context) ?? 0;

export const noteRollback = (context: TransactionContext): void => {
  rollbacks.set(context, rollbacksOf(context) + 1);
};

export const transactionMemory = <Fact extends object>() => {
  const facts = new WeakMap<
    TransactionContext,
    { readonly fact: Fact; readonly rollbacks: number }
  >();
  return {
    recall: (context: TransactionContext): Fact | undefined => {
      const known = facts.get(context);
      return known?.rollbacks === rollbacksOf(context) ? known.fact : undefined;
    },
    keep: (context: TransactionContext, fact: Fact): Fact => {
      facts.set(context, { fact, rollbacks: rollbacksOf(context) });
      return fact;
    },
    forget: (context: TransactionContext): void => {
      facts.delete(context);
    },
  };
};
