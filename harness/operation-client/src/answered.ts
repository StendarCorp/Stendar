import type { AnyContract, OutputOf } from './operation.js';

const released = Symbol('released by the operation client');

export class AnsweredOperation<Contract extends AnyContract> {
  readonly #released = released;
  public readonly operationId: string;
  public readonly requestId: string;
  public readonly output: OutputOf<Contract>;

  public constructor(
    proof: typeof released,
    answer: {
      readonly operationId: string;
      readonly requestId: string;
      readonly output: OutputOf<Contract>;
    },
  ) {
    if (proof !== released) throw new TypeError('only the operation client releases an answer');
    this.operationId = answer.operationId;
    this.requestId = answer.requestId;
    this.output = answer.output;
  }

  public static isReleased(value: unknown): value is AnsweredOperation<AnyContract> {
    return (
      typeof value === 'object' &&
      value !== null &&
      #released in value &&
      value.#released === released
    );
  }
}

export const releaseAnswer = <Contract extends AnyContract>(answer: {
  readonly operationId: string;
  readonly requestId: string;
  readonly output: OutputOf<Contract>;
}): AnsweredOperation<Contract> => new AnsweredOperation<Contract>(released, answer);

export const isAnswered = (value: unknown): value is AnsweredOperation<AnyContract> =>
  AnsweredOperation.isReleased(value);
