import { lstatSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileErrorCode } from '@stendar/client-protocol/installation';
import { ownedByCurrentUser } from './owner-restricted-sqlite.js';

const legacySnapshotName = /^stendar-lineage-inspect-[A-Za-z0-9]{6}$/u;

const failureCodeOf = (operation: () => void): string | undefined => {
  try {
    operation();
    return undefined;
  } catch (cause) {
    const code = fileErrorCode(cause) ?? 'unknown';
    return code === 'ENOENT' ? undefined : code;
  }
};

export const removeLegacyInspectionSnapshots = (): readonly string[] => {
  const failures = new Set<string>();
  const attempt = (operation: () => void): void => {
    const code = failureCodeOf(operation);
    if (code !== undefined) failures.add(code);
  };
  attempt(() => {
    for (const name of readdirSync(tmpdir())) {
      if (!legacySnapshotName.test(name)) continue;
      const snapshotPath = path.join(tmpdir(), name);
      attempt(() => {
        const stats = lstatSync(snapshotPath);
        if (!stats.isDirectory() || !ownedByCurrentUser(stats)) return;
        rmSync(snapshotPath, { recursive: true, force: true });
      });
    }
  });
  return [...failures];
};
