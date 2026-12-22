import { createRequire, registerHooks, syncBuiltinESMExports } from 'node:module';
import {
  testClockPreload,
  joinTestProcesses,
  lastTestProcess,
  testProcessesOf,
  testProcessVariable,
  withTestClock,
  withoutTestClock,
  anchorTestClock,
} from './test-clock-option.ts';

const testClockLead = 3653 * 86_400_000;

const systemNowKey = Symbol.for('stendar.test-clock.system-now');
const offsetKey = Symbol.for('stendar.test-clock.offset');
const nodeArgumentsKey = Symbol.for('stendar.test-clock.node-arguments');
const testProcessKey = Symbol.for('stendar.test-clock.test-process');
const nodeArguments: readonly string[] = Object.freeze(['--require', testClockPreload]);

const testClockOffset = (): number | undefined => {
  const offset: unknown = Reflect.get(Date, offsetKey);
  return typeof offset === 'number' ? offset : undefined;
};

export const systemNow = (): number => {
  const read: unknown = Reflect.get(Date, systemNowKey);
  const now: unknown = typeof read === 'function' ? Reflect.apply(read, undefined, []) : undefined;
  return typeof now === 'number' ? now : Date.now();
};

let inheritedTestProcesses: string | undefined;

export const ownTestProcess = (): string | undefined => {
  const own: unknown = Reflect.get(Date, testProcessKey);
  return typeof own === 'string' ? own : undefined;
};

const withClockPairs = (pairs: readonly unknown[]): readonly unknown[] => {
  const nodeOptionsPair = 'NODE_OPTIONS=';
  const carriedPairs = [nodeOptionsPair, `${testProcessVariable}=`];
  const current = pairs.find(
    (pair): pair is string => typeof pair === 'string' && pair.startsWith(nodeOptionsPair),
  );
  return [
    ...pairs.filter(
      (pair) => typeof pair !== 'string' || !carriedPairs.some((name) => pair.startsWith(name)),
    ),
    `${nodeOptionsPair}${withTestClock(current?.slice(nodeOptionsPair.length))}`,
    ...Object.entries(
      joinTestProcesses(
        inheritedTestProcesses,
        ...testProcessesOf(pairs.filter((pair) => typeof pair === 'string')),
      ),
    ).map(([name, processes]) => `${name}=${processes}`),
  ];
};

const clockEnvironment = (env: object): Record<string, unknown> => {
  const nodeOptions: unknown = Reflect.get(env, 'NODE_OPTIONS');
  const given: unknown = Reflect.get(env, testProcessVariable);
  return {
    ...env,
    ...joinTestProcesses(inheritedTestProcesses, typeof given === 'string' ? given : undefined),
    NODE_OPTIONS: withTestClock(typeof nodeOptions === 'string' ? nodeOptions : undefined),
  };
};

const withClockInProcessEnvironment = <Result>(run: () => Result): Result => {
  const restoreClock = anchorTestClock(process.env);
  Object.assign(process.env, joinTestProcesses(inheritedTestProcesses));
  try {
    return run();
  } finally {
    delete process.env[testProcessVariable];
    restoreClock();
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
      if (property === nodeArgumentsKey) return nodeArguments;
      if (property === testProcessKey) return lastTestProcess(inheritedTestProcesses);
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
                execArgv: [...inherited, ...nodeArguments],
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
  inheritedTestProcesses = process.env[testProcessVariable];
  delete process.env[testProcessVariable];
  const nodeOptions = withoutTestClock(process.env.NODE_OPTIONS);
  if (nodeOptions === '') {
    delete process.env.NODE_OPTIONS;
  } else {
    process.env.NODE_OPTIONS = nodeOptions;
  }
};
