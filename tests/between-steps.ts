import { syncBuiltinESMExports } from 'node:module';

export interface StepSource {
  readonly owner: object;
  readonly methods: readonly string[];
}

const wrapped = (source: StepSource, before: (method: string) => void): (() => void) => {
  const originals = source.methods.map((method) => {
    const original: unknown = Reflect.get(source.owner, method);
    if (typeof original !== 'function') throw new TypeError(`${method} is not a function`);
    Reflect.set(source.owner, method, function (this: unknown, ...values: unknown[]): unknown {
      before(method);
      const outcome: unknown = Reflect.apply(original, this, values);
      return outcome;
    });
    return { method, original };
  });
  return () => {
    for (const { method, original } of originals) Reflect.set(source.owner, method, original);
  };
};

export const interruptedBefore = async <T>(input: {
  readonly step: number | 'each';
  readonly sources: readonly StepSource[];
  readonly interrupt: () => void;
  readonly work: () => T | Promise<T>;
}): Promise<{ readonly step: string | undefined; readonly outcome: T }> => {
  let taken = 0;
  let step: string | undefined;
  let interrupting = false;
  const restore = input.sources.map((source) =>
    wrapped(source, (method) => {
      if (interrupting) return;
      taken += 1;
      if (input.step !== 'each' && taken !== input.step) return;
      step = `${String(taken)} ${method}`;
      interrupting = true;
      try {
        input.interrupt();
      } finally {
        interrupting = false;
      }
    }),
  );
  syncBuiltinESMExports();
  try {
    const outcome = await input.work();
    return { step, outcome };
  } finally {
    for (const undo of restore.toReversed()) undo();
    syncBuiltinESMExports();
  }
};
