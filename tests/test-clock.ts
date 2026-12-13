import { createRequire, registerHooks, syncBuiltinESMExports } from 'node:module';
import { fileURLToPath } from 'node:url';

export const testClockAnchor = Date.UTC(2037, 5, 15, 12);

export const testClockOffsetVariable = 'TEST_CLOCK_OFFSET_MS';
export const testClockOption = `--require=${JSON.stringify(
  fileURLToPath(new URL('test-clock-preload.ts', import.meta.url)),
)}`;

const systemNowKey = Symbol.for('stendar.test-clock.system-now');
const offsetKey = Symbol.for('stendar.test-clock.offset');
const childProcessSpecifiers: ReadonlySet<string> = new Set([
  'child_process',
  'node:child_process',
]);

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
  (nodeOptions ?? '').split(testClockOption).join(' ').replaceAll(/\s+/gu, ' ').trim();

const withTestClock = (nodeOptions: string | undefined): string =>
  [withoutTestClock(nodeOptions), testClockOption].filter((part) => part !== '').join(' ');

export const anchorTestClock = (env: NodeJS.ProcessEnv): (() => void) => {
  const original = { nodeOptions: env.NODE_OPTIONS, offset: env[testClockOffsetVariable] };
  env.NODE_OPTIONS = withTestClock(original.nodeOptions);
  env[testClockOffsetVariable] = String(testClockOffset() ?? testClockAnchor - systemNow());
  return () => {
    for (const [name, value] of [
      ['NODE_OPTIONS', original.nodeOptions],
      [testClockOffsetVariable, original.offset],
    ] as const) {
      if (value === undefined) {
        delete env[name];
      } else {
        env[name] = value;
      }
    }
  };
};

const withClockPairs = (pairs: readonly unknown[], offset: string): readonly unknown[] => {
  const nodeOptionsPair = 'NODE_OPTIONS=';
  const current = pairs.find(
    (pair): pair is string => typeof pair === 'string' && pair.startsWith(nodeOptionsPair),
  );
  return [
    ...pairs.filter(
      (pair) =>
        pair !== current &&
        !(typeof pair === 'string' && pair.startsWith(`${testClockOffsetVariable}=`)),
    ),
    `${nodeOptionsPair}${withTestClock(current?.slice(nodeOptionsPair.length))}`,
    `${testClockOffsetVariable}=${offset}`,
  ];
};

const withClockEnvironment = (argument: unknown, offset: string): unknown => {
  if (
    typeof argument !== 'object' ||
    argument === null ||
    Array.isArray(argument) ||
    !('env' in argument) ||
    typeof argument.env !== 'object' ||
    argument.env === null
  ) {
    return argument;
  }
  const env: Readonly<Record<string, unknown>> = { ...argument.env };
  const nodeOptions = typeof env.NODE_OPTIONS === 'string' ? env.NODE_OPTIONS : undefined;
  return {
    ...argument,
    env: { ...env, NODE_OPTIONS: withTestClock(nodeOptions), [testClockOffsetVariable]: offset },
  };
};

const runWithTestClock = (module: object, name: string, offset: string): void => {
  const run: unknown = Reflect.get(module, name);
  if (typeof run !== 'function') {
    throw new Error(`Node no longer exports child_process.${name}.`);
  }
  Reflect.set(
    module,
    name,
    new Proxy(run, {
      apply: (target, receiver, call: unknown[]): unknown => {
        const result: unknown = Reflect.apply(
          target,
          receiver,
          call.map((argument) => withClockEnvironment(argument, offset)),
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

const patchChildProcess = (offset: string): void => {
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
      if (
        typeof options === 'object' &&
        options !== null &&
        'envPairs' in options &&
        Array.isArray(options.envPairs)
      ) {
        Reflect.set(options, 'envPairs', withClockPairs(options.envPairs, offset));
      }
      const started: unknown = Reflect.apply(spawn, this, [options]);
      return started;
    },
  );
  for (const name of ['spawnSync', 'execFileSync', 'execSync']) {
    runWithTestClock(childProcess, name, offset);
  }
  syncBuiltinESMExports();
};

const carryToChildren = (offset: string): void => {
  let patched = false;
  registerHooks({
    resolve: (specifier, context, nextResolve) => {
      const resolved = nextResolve(specifier, context);
      if (!patched && childProcessSpecifiers.has(specifier)) {
        patched = true;
        patchChildProcess(offset);
      }
      return resolved;
    },
  });
  const nodeOptions = withoutTestClock(process.env.NODE_OPTIONS);
  if (nodeOptions === '') {
    delete process.env.NODE_OPTIONS;
  } else {
    process.env.NODE_OPTIONS = nodeOptions;
  }
  delete process.env[testClockOffsetVariable];
};

export const installTestClock = (): void => {
  const setting = process.env[testClockOffsetVariable];
  if (testClockOffset() !== undefined || setting === undefined) return;
  const offset = Number(setting);
  if (!Number.isSafeInteger(offset)) {
    throw new Error(
      `${testClockOffsetVariable} must be a whole number of milliseconds, not ${setting}.`,
    );
  }
  globalThis.Date = shiftedDate(offset);
  carryToChildren(setting);
};
