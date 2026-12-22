import { delimiter } from 'node:path';
import { fileURLToPath } from 'node:url';

export const testClockPreload = fileURLToPath(new URL('test-clock-preload.ts', import.meta.url));
export const testProcessVariable = 'STENDAR_TEST_PROCESS';
export const testClockOption = `--require=${JSON.stringify(testClockPreload)}`;

const processesIn = (value: string | undefined): readonly string[] =>
  (value ?? '').split(delimiter).filter((part) => part !== '');

export const testProcessesOf = (environment: readonly string[]): readonly string[] =>
  processesIn(
    environment
      .find((pair) => pair.startsWith(`${testProcessVariable}=`))
      ?.slice(testProcessVariable.length + 1),
  );

export const joinTestProcesses = (
  ...values: readonly (string | undefined)[]
): Readonly<Record<string, string>> => {
  const processes = new Set(values.flatMap(processesIn));
  return processes.size === 0 ? {} : { [testProcessVariable]: [...processes].join(delimiter) };
};

export const testProcessKey = Symbol.for('stendar.test-clock.test-process');

export const ownTestProcess = (): string | undefined => {
  const own: unknown = Reflect.get(Date, testProcessKey);
  return typeof own === 'string' ? own : undefined;
};

export const lastTestProcess = (value: string | undefined): string | undefined =>
  processesIn(value).at(-1);

export const withoutTestClock = (nodeOptions: string | undefined): string =>
  (nodeOptions ?? '')
    .split(testClockOption)
    .map((part) => part.trim())
    .filter((part) => part !== '')
    .join(' ');

export const withTestClock = (nodeOptions: string | undefined): string =>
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
