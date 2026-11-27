import { Effect } from 'effect';
import { defineCoordinatedTransition } from '@stendar/control/coordination';
import type { TransactionContext } from '@stendar/control/resources';

const synchronousWrite = (
  _context: TransactionContext,
  _input: { readonly id: string },
): void => {};

const asynchronousWrite = (_context: TransactionContext, _input: { readonly id: string }) =>
  Effect.void;

defineCoordinatedTransition({
  id: 'fixture.async-operation',
  operations: [synchronousWrite, asynchronousWrite],
});
