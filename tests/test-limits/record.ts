interface TestLimitSettings {
  readonly directory: string;
  readonly unlimitedWorkMilliseconds: number;
}

declare module 'vitest' {
  export interface ProvidedContext {
    readonly testLimits: TestLimitSettings;
  }
}

export interface TestLimitRecord {
  readonly pid: number;
  readonly startTime: string;
  readonly change: number;
  readonly file: string;
  readonly tests: readonly string[];
  readonly limitMilliseconds?: number;
  readonly deadline: number;
}

const readMonotonicClock = process.hrtime.bigint;

export const monotonicMilliseconds = (): number => Number(readMonotonicClock() / 1_000_000n);

const isTestLimitRecord = (value: unknown): value is TestLimitRecord =>
  typeof value === 'object' &&
  value !== null &&
  'pid' in value &&
  typeof value.pid === 'number' &&
  'startTime' in value &&
  typeof value.startTime === 'string' &&
  'change' in value &&
  typeof value.change === 'number' &&
  'file' in value &&
  typeof value.file === 'string' &&
  'tests' in value &&
  Array.isArray(value.tests) &&
  value.tests.every((name) => typeof name === 'string') &&
  (!('limitMilliseconds' in value) || typeof value.limitMilliseconds === 'number') &&
  'deadline' in value &&
  typeof value.deadline === 'number';

export const parseTestLimitRecord = (text: string): TestLimitRecord => {
  const value: unknown = JSON.parse(text);
  if (!isTestLimitRecord(value)) throw new Error(`This is no test limit record: ${text}`);
  return value;
};
