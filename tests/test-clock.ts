import { createRequire, registerHooks, syncBuiltinESMExports } from 'node:module';
import { fileURLToPath } from 'node:url';

export const testClockLead = 3653 * 86_400_000;

const testClockPreload = fileURLToPath(new URL('test-clock-preload.ts', import.meta.url));
export const testClockOption = `--require=${JSON.stringify(testClockPreload)}`;

const systemNowKey = Symbol.for('stendar.test-clock.system-now');
const offsetKey = Symbol.for('stendar.test-clock.offset');

export const testClockOffset = (): number | undefined => {
  const offset: unknown = Reflect.get(Date, offsetKey);
  return typeof offset === 'number' ? offset : undefined;
};

export const systemNow = (): number => {
  const read: unknown = Reflect.get(Date, systemNowKey);
  const now: unknown = typeof read === 'function' ? Reflect.apply(read, undefined, []) : undefined;
  return typeof now === 'number' ? now : Date.now();
};

const withoutTestClock = (nodeOptions: string | undefined): string =>
  (nodeOptions ?? '')
    .split(testClockOption)
    .map((part) => part.trim())
    .filter((part) => part !== '')
    .join(' ');

const withTestClock = (nodeOptions: string | undefined): string =>
  [withoutTestClock(nodeOptions), testClockOption].filter((part) => part !== '').join(' ');

export const anchorTestClock = (env: NodeJS.ProcessEnv): (() => void) => {
  const original = env.NODE_OPTIONS;
  env.NODE_OPTIONS = withTestClock(original);
  return () => {
    if (original === undefined) {
      delete env.NODE_OPTIONS;
    } else {
      env.NODE_OPTIONS = original;
    }
  };
};

const withClockPairs = (pairs: readonly unknown[]): readonly unknown[] => {
  const nodeOptionsPair = 'NODE_OPTIONS=';
  const current = pairs.find(
    (pair): pair is string => typeof pair === 'string' && pair.startsWith(nodeOptionsPair),
  );
  return [
    ...pairs.filter((pair) => pair !== current),
    `${nodeOptionsPair}${withTestClock(current?.slice(nodeOptionsPair.length))}`,
  ];
};

const clockEnvironment = (env: object): Record<string, unknown> => {
  const nodeOptions: unknown = Reflect.get(env, 'NODE_OPTIONS');
  return {
    ...env,
    NODE_OPTIONS: withTestClock(typeof nodeOptions === 'string' ? nodeOptions : undefined),
  };
};

const withClockInProcessEnvironment = <Result>(run: () => Result): Result => {
  const restore = anchorTestClock(process.env);
  try {
    return run();
  } finally {
    restore();
  }
};

const isOptions = (argument: unknown): argument is object =>
  typeof argument === 'object' && argument !== null && !Array.isArray(argument);

const givenEnvironment = (options: unknown): object | undefined => {
  const env: unknown = isOptions(options) ? Reflect.get(options, 'env') : undefined;
  return typeof env === 'object' && env !== null ? env : undefined;
};

const runWithTestClock = (module: object, name: string): void => {
  const run: unknown = Reflect.get(module, name);
  if (typeof run !== 'function') {
    throw new Error(`Node no longer exports child_process.${name}.`);
  }
  Reflect.set(
    module,
    name,
    new Proxy(run, {
      apply: (target, receiver, call: unknown[]): unknown => {
        const at = call.findIndex((argument, index) => index > 0 && isOptions(argument));
        const options: unknown = at === -1 ? undefined : call[at];
        const env = givenEnvironment(options);
        if (env === undefined || !isOptions(options)) {
          return withClockInProcessEnvironment((): unknown => {
            const result: unknown = Reflect.apply(target, receiver, call);
            return result;
          });
        }
        const result: unknown = Reflect.apply(
          target,
          receiver,
          call.map((argument, index) =>
            index === at ? { ...options, env: clockEnvironment(env) } : argument,
          ),
        );
        return result;
      },
    }),
  );
};

const shiftedDate = (offset: number): DateConstructor => {
  const SystemDate = Date;
  const realNow = SystemDate.now.bind(SystemDate);
  const shiftedNow = (): number => realNow() + offset;
  SystemDate.now = shiftedNow;
  const shifted = new Proxy(SystemDate, {
    apply: (): string => new SystemDate(shiftedNow()).toString(),
    construct: (target, call: unknown[], newTarget): object => {
      const made: unknown = Reflect.construct(
        target,
        call.length === 0 ? [shiftedNow()] : call,
        newTarget,
      );
      if (!(made instanceof SystemDate)) {
        throw new Error('The test clock could not construct a Date.');
      }
      return made;
    },
    get: (target, property, receiver): unknown => {
      if (property === systemNowKey) return realNow;
      if (property === offsetKey) return offset;
      return Reflect.get(target, property, receiver);
    },
  });
  Object.defineProperty(SystemDate.prototype, 'constructor', {
    configurable: true,
    enumerable: false,
    value: shifted,
    writable: true,
  });
  return shifted;
};

const patchChildProcess = (): void => {
  const childProcess: unknown = createRequire(import.meta.url)('node:child_process');
  const processClass: unknown =
    typeof childProcess === 'object' && childProcess !== null
      ? Reflect.get(childProcess, 'ChildProcess')
      : undefined;
  const prototype: unknown =
    typeof processClass === 'function' ? Reflect.get(processClass, 'prototype') : undefined;
  const spawn: unknown =
    typeof prototype === 'object' && prototype !== null
      ? Reflect.get(prototype, 'spawn')
      : undefined;
  if (
    typeof childProcess !== 'object' ||
    childProcess === null ||
    typeof prototype !== 'object' ||
    prototype === null ||
    typeof spawn !== 'function'
  ) {
    throw new Error('Node no longer starts child processes through ChildProcess.spawn.');
  }
  Reflect.set(
    prototype,
    'spawn',
    function spawnWithTestClock(this: unknown, options: unknown): unknown {
      if (typeof options !== 'object' || options === null) {
        throw new Error('Node no longer passes ChildProcess.spawn its options as an object.');
      }
      const pairs: unknown = Reflect.get(options, 'envPairs');
      if (pairs === undefined || Array.isArray(pairs)) {
        Reflect.set(options, 'envPairs', withClockPairs(pairs ?? []));
      }
      const started: unknown = Reflect.apply(spawn, this, [options]);
      return started;
    },
  );
  for (const name of ['spawnSync', 'execFileSync', 'execSync']) {
    runWithTestClock(childProcess, name);
  }
  syncBuiltinESMExports();
};

const patchWorkerThreads = (): void => {
  const workerThreads: unknown = createRequire(import.meta.url)('node:worker_threads');
  const worker: unknown =
    typeof workerThreads === 'object' && workerThreads !== null
      ? Reflect.get(workerThreads, 'Worker')
      : undefined;
  const sharedEnvironment: unknown =
    typeof workerThreads === 'object' && workerThreads !== null
      ? Reflect.get(workerThreads, 'SHARE_ENV')
      : undefined;
  if (typeof workerThreads !== 'object' || workerThreads === null || typeof worker !== 'function') {
    throw new Error('Node no longer exports worker_threads.Worker.');
  }
  Reflect.set(
    workerThreads,
    'Worker',
    new Proxy(worker, {
      construct: (target, call: unknown[], newTarget): object => {
        const [source, options] = call;
        const given: object = isOptions(options) ? options : {};
        const env: unknown = Reflect.get(given, 'env');
        if (env !== undefined && env === sharedEnvironment) {
          throw new Error(
            'A worker that shares its environment cannot run on the test clock. Give it its own environment.',
          );
        }
        const execArgv: unknown = Reflect.get(given, 'execArgv');
        const inherited: readonly unknown[] = Array.isArray(execArgv) ? execArgv : process.execArgv;
        const explicit = givenEnvironment(given);
        const start = (): unknown => {
          const started: unknown = Reflect.construct(
            target,
            [
              source,
              {
                ...given,
                ...(explicit === undefined ? {} : { env: clockEnvironment(explicit) }),
                execArgv: [...inherited, '--require', testClockPreload],
              },
            ],
            newTarget,
          );
          return started;
        };
        const made = explicit === undefined ? withClockInProcessEnvironment(start) : start();
        if (typeof made !== 'object' || made === null) {
          throw new Error('The test clock could not construct a worker.');
        }
        return made;
      },
    }),
  );
  syncBuiltinESMExports();
};

const patches: ReadonlyMap<string, () => void> = new Map([
  ['child_process', patchChildProcess],
  ['node:child_process', patchChildProcess],
  ['worker_threads', patchWorkerThreads],
  ['node:worker_threads', patchWorkerThreads],
]);

const carryToChildren = (): void => {
  const patched = new Set<() => void>();
  const patchFor = (specifier: string): void => {
    const patch = patches.get(specifier);
    if (patch !== undefined && !patched.has(patch)) {
      patched.add(patch);
      patch();
    }
  };
  registerHooks({
    resolve: (specifier, context, nextResolve) => {
      const resolved = nextResolve(specifier, context);
      patchFor(specifier);
      return resolved;
    },
  });
};

export const installTestClock = (): void => {
  if (testClockOffset() !== undefined) return;
  globalThis.Date = shiftedDate(testClockLead);
  carryToChildren();
  const nodeOptions = withoutTestClock(process.env.NODE_OPTIONS);
  if (nodeOptions === '') {
    delete process.env.NODE_OPTIONS;
  } else {
    process.env.NODE_OPTIONS = nodeOptions;
  }
};
