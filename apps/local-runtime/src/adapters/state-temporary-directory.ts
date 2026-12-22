import { lstatSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { Data } from 'effect';
import { ownerDirectoryMode, restrictOwnerDirectory } from './owner-restricted-sqlite.js';

export class StateTemporaryDirectoryUnavailable extends Data.TaggedError(
  'StateTemporaryDirectoryUnavailable',
)<{
  readonly cause: unknown;
}> {}

const claimName = 'created-by-stendar';

const abandonedFileNames = [/^inspected-[0-9a-f]{16}\.sqlite(?:-wal|-shm|-journal)?$/u] as const;

const temporaryDirectory = (stateDirectory: string): string =>
  path.join(stateDirectory, 'temporary');

const isClaimed = (directoryPath: string): boolean =>
  lstatSync(path.join(directoryPath, claimName), { throwIfNoEntry: false })?.isDirectory() === true;

const refuseUnclaimedContent = (directoryPath: string): void => {
  if (lstatSync(directoryPath, { throwIfNoEntry: false })?.isDirectory() !== true) return;
  if (isClaimed(directoryPath) || readdirSync(directoryPath).length === 0) return;
  throw new Error(
    `${directoryPath} holds files and Stendar did not create it; move it out of the state directory`,
  );
};

export const openStateTemporaryDirectory = (stateDirectory: string): string => {
  const directoryPath = temporaryDirectory(stateDirectory);
  restrictOwnerDirectory({
    directoryPath: stateDirectory,
    label: 'state directory',
    ownership: 'stendar-owned',
  });
  refuseUnclaimedContent(directoryPath);
  restrictOwnerDirectory({
    directoryPath,
    label: 'state temporary directory',
    ownership: 'stendar-owned',
  });
  mkdirSync(path.join(directoryPath, claimName), { recursive: true, mode: ownerDirectoryMode });
  return directoryPath;
};

export const clearStateTemporaryDirectory = (stateDirectory: string): void => {
  const directoryPath = openStateTemporaryDirectory(stateDirectory);
  for (const entry of readdirSync(directoryPath, { withFileTypes: true })) {
    if (!entry.isFile() || !abandonedFileNames.some((name) => name.test(entry.name))) continue;
    rmSync(path.join(directoryPath, entry.name), { force: true });
  }
};
