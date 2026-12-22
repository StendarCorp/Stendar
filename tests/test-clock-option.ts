import { fileURLToPath } from 'node:url';

export const testClockPreload = fileURLToPath(new URL('test-clock-preload.ts', import.meta.url));
export const testProcessVariable = 'STENDAR_TEST_PROCESS';
export const testClockOption = `--require=${JSON.stringify(testClockPreload)}`;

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
