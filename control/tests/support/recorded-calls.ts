type AnyFunction = (...values: never[]) => unknown;

const isFunction = (value: unknown): value is AnyFunction => typeof value === 'function';

const FRAME_IN_THE_SOURCES = /(?:\(|at )(?:file:\/\/)?(\/\S+\/src\/\S+\.ts):(\d+):\d+\)?$/u;

const OUTSIDE_THE_SOURCES = 'outside the sources';

const callerInTheSources = (): string => {
  const frames = new Error('called').stack?.split('\n') ?? [];
  for (const frame of frames) {
    const [, file, line] = FRAME_IN_THE_SOURCES.exec(frame) ?? [];
    if (file !== undefined && line !== undefined) return `${file}:${line}`;
  }
  return OUTSIDE_THE_SOURCES;
};

export const functionsOf = (module: object): readonly string[] =>
  Object.entries(module).flatMap(([name, value]) => (isFunction(value) ? [name] : []));

export const recordCalls = <Module extends object>(
  real: Module,
  note: (callSite: string) => void,
): Module => ({
  ...real,
  ...Object.fromEntries(
    Object.entries(real).flatMap(([name, value]) =>
      isFunction(value)
        ? [
            [
              name,
              new Proxy(value, {
                apply: (target, self, values): unknown => {
                  note(`${callerInTheSources()} ${name}`);
                  return Reflect.apply(target, self, values);
                },
              }),
            ],
          ]
        : [],
    ),
  ),
});
