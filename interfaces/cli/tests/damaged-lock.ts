import { execFileSync } from 'node:child_process';
import { symlinkSync, writeFileSync } from 'node:fs';

export interface DamagedLock {
  readonly place: (lockPath: string) => void;
  readonly detail: string;
}

export const damagedLocks: Readonly<Record<string, DamagedLock>> = {
  'holds text that is not a lock record': {
    place: (lockPath) => {
      writeFileSync(lockPath, 'not a lock\n');
    },
    detail: 'is not valid JSON',
  },
  'is a symbolic link to nothing': {
    place: (lockPath) => {
      symlinkSync(`${lockPath}.gone`, lockPath);
    },
    detail: 'is a symbolic link, not a regular file',
  },
  'is a named pipe': {
    place: (lockPath) => {
      execFileSync('mkfifo', [lockPath]);
    },
    detail: 'is a named pipe, not a regular file',
  },
};

export const damagedLockRows = Object.entries(damagedLocks);
