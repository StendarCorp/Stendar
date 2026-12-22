import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

export interface TestProgress {
  readonly at: number;
  readonly limitsEnd: number;
  readonly tests: readonly string[];
  readonly debugged: boolean;
}

const readMonotonicClock = process.hrtime.bigint;
const files = { read: readFileSync, write: writeFileSync, rename: renameSync, remove: rmSync };
const startedBy = (mainPid: number): string => `stendar-test-process-${String(mainPid)}-`;

export const newProgressFile = (): string =>
  path.join(tmpdir(), `${startedBy(process.pid)}${randomUUID()}`);

export const isFromParentProcess = (file: string): boolean =>
  path.basename(file).startsWith(startedBy(process.ppid));

const unfinished = (file: string): string => `${file}.next`;

export const monotonicMilliseconds = (): number => Number(readMonotonicClock() / 1_000_000n);

export const writeProgress = (file: string, progress: TestProgress): void => {
  files.write(unfinished(file), JSON.stringify(progress));
  files.rename(unfinished(file), file);
};

const isTestProgress = (value: unknown): value is TestProgress =>
  typeof value === 'object' &&
  value !== null &&
  'at' in value &&
  typeof value.at === 'number' &&
  'limitsEnd' in value &&
  typeof value.limitsEnd === 'number' &&
  'tests' in value &&
  Array.isArray(value.tests) &&
  value.tests.every((name) => typeof name === 'string') &&
  'debugged' in value &&
  typeof value.debugged === 'boolean';

export const readProgress = (file: string): TestProgress | undefined => {
  try {
    const value: unknown = JSON.parse(files.read(file, 'utf8'));
    return isTestProgress(value) ? value : undefined;
  } catch (cause) {
    if (cause instanceof SyntaxError) return undefined;
    if (cause instanceof Error && 'code' in cause && cause.code === 'ENOENT') return undefined;
    throw cause;
  }
};

export const removeProgress = (file: string): void => {
  files.remove(unfinished(file), { force: true });
  files.remove(file, { force: true });
};
