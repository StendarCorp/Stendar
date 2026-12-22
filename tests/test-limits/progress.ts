import { randomUUID } from 'node:crypto';
import { openSync, readFileSync, rmSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

export interface TestProgress {
  readonly at: number;
  readonly limitsEnd: number;
  readonly tests: readonly string[];
  readonly debugged: boolean;
}

const readMonotonicClock = process.hrtime.bigint;
const files = { open: openSync, read: readFileSync, write: writeSync, remove: rmSync };
const startedBy = (mainPid: number): string => `stendar-test-process-${String(mainPid)}-`;

export const newProgressFile = (): string =>
  path.join(tmpdir(), `${startedBy(process.pid)}${randomUUID()}`);

export const isFromParentProcess = (file: string): boolean =>
  path.basename(file).startsWith(startedBy(process.ppid));

export const monotonicMilliseconds = (): number => Number(readMonotonicClock() / 1_000_000n);

export const progressRecorder = (file: string): ((progress: TestProgress) => void) => {
  const descriptor = files.open(file, 'w', 0o600);
  let longest = 0;
  return (progress) => {
    const record = Buffer.from(JSON.stringify(progress));
    longest = Math.max(longest, record.byteLength);
    files.write(
      descriptor,
      Buffer.concat([record, Buffer.alloc(longest - record.byteLength, ' ')]),
      0,
      longest,
      0,
    );
  };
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
  files.remove(file, { force: true });
};
