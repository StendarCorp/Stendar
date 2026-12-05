import { execFileSync } from 'node:child_process';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { isolatedChildEnvironment } from '../../../tests/isolated-home.js';

export interface DamagedLock {
  readonly place: (lockPath: string) => void;
  readonly detail: string;
}

const boundSocket = 'import socket, sys; socket.socket(socket.AF_UNIX).bind(sys.argv[1])';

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
  'is a directory': {
    place: (lockPath) => {
      mkdirSync(lockPath);
    },
    detail: 'is a directory, not a regular file',
  },
  'is a socket': {
    place: (lockPath) => {
      execFileSync('python3', ['-I', '-c', boundSocket, path.basename(lockPath)], {
        cwd: path.dirname(lockPath),
        env: { ...isolatedChildEnvironment(), PATH: process.env.PATH },
      });
    },
    detail: 'is a socket, not a regular file',
  },
};

export const damagedLockRows = Object.entries(damagedLocks);
