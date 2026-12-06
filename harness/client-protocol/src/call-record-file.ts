import { rmSync } from 'node:fs';
import { join } from 'node:path';

export const callRecordPath = (stateDirectory: string): string =>
  join(stateDirectory, 'calls.jsonl');

export const previousCallRecordPath = (stateDirectory: string): string =>
  join(stateDirectory, 'calls.previous.jsonl');

export const clearCallRecord = (stateDirectory: string): void => {
  rmSync(callRecordPath(stateDirectory), { force: true });
  rmSync(previousCallRecordPath(stateDirectory), { force: true });
};
