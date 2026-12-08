import type { Effect } from 'effect';
import type { TransactionContext } from '../resources/index.js';

type WriteOperation<Input> = (context: TransactionContext, input: Input) => void;
type AnyWriteOperation = (context: TransactionContext, input: never) => void;
type SynchronousOperations<Operations extends readonly AnyWriteOperation[]> = {
  readonly [Index in keyof Operations]: ReturnType<Operations[Index]> extends
    | PromiseLike<unknown>
    | Effect.Effect<unknown, unknown, unknown>
    ? never
    : Operations[Index];
};

type OperationInput<Operation> = Operation extends WriteOperation<infer Input> ? Input : never;

export type CoordinatedTransitionInputs<Operations extends readonly AnyWriteOperation[]> = {
  readonly [Index in keyof Operations]: OperationInput<Operations[Index]>;
};

export class CoordinatedTransition<Operations extends readonly AnyWriteOperation[]> {
  readonly id: string;
  readonly operations: readonly AnyWriteOperation[];
  declare private readonly operationTypes: Operations;

  private constructor(id: string, operations: readonly AnyWriteOperation[]) {
    this.id = id;
    this.operations = operations;
  }

  static define<
    const Operations extends readonly [
      WriteOperation<never>,
      WriteOperation<never>,
      ...WriteOperation<never>[],
    ],
  >(
    this: void,
    {
      id,
      operations,
    }: {
      readonly id: string;
      readonly operations: Operations & SynchronousOperations<Operations>;
    },
  ): CoordinatedTransition<Operations> {
    if (id.length === 0) {
      throw new TypeError('coordinated transition ID must not be empty');
    }
    Object.freeze(operations);
    const transition = new CoordinatedTransition<Operations>(id, operations);
    Object.freeze(transition);
    return transition;
  }
}

export const defineCoordinatedTransition = CoordinatedTransition.define;
