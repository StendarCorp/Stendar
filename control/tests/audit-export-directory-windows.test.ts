import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFilesystemAuditExportDirectory } from '@stendar/control/audit/assembly';

const isCallable = (value: unknown): value is (...args: readonly unknown[]) => unknown =>
  typeof value === 'function';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    chmod: async () => undefined,
    lstat: async (target: Parameters<typeof actual.lstat>[0]) => {
      const metadata = await actual.lstat(target);
      return new Proxy(metadata, {
        get(receiver, property, handler) {
          if (property === 'mode') {
            return (metadata.mode & ~0o777) | 0o666;
          }
          const value: unknown = Reflect.get(receiver, property, handler);
          return isCallable(value) ? value.bind(receiver) : value;
        },
      });
    },
  };
});

const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform');

const tempDirectories: string[] = [];

const createStateDirectory = (): string => {
  const directory = mkdtempSync(join(tmpdir(), 'stendar-audit-export-windows-'));
  tempDirectories.push(directory);
  return directory;
};

afterEach(() => {
  if (platformDescriptor !== undefined) {
    Object.defineProperty(process, 'platform', platformDescriptor);
  }
  for (const directory of tempDirectories.splice(0)) {
    rmSync(directory, { force: true, recursive: true });
  }
});

describe('filesystem audit export directory on Windows', () => {
  it('publishes owner-protected export files when POSIX permission bits are not honored', async () => {
    const stateDirectory = createStateDirectory();
    Object.defineProperty(process, 'platform', { configurable: true, value: 'win32' });
    const directory = createFilesystemAuditExportDirectory(stateDirectory);
    await Effect.runPromise(directory.acquire());
    await Effect.runPromise(directory.writeBytes('export.jsonl', Uint8Array.from([1, 2, 3])));
    const exportDirectory = join(stateDirectory, 'audit-exports');
    expect(readdirSync(exportDirectory)).toEqual(['export.jsonl']);
    expect(readFileSync(join(exportDirectory, 'export.jsonl'))).toEqual(Buffer.from([1, 2, 3]));
  });
});
