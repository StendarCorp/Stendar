import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  lstatSync,
  openSync,
} from 'node:fs';
import { basename, join } from 'node:path';

import {
  nodeStateFileSystem,
  replaceStateFileSync,
  writeAllSync,
  type StateFileReplacement,
} from '@stendar/control/resources/state-file';

export function publishReport(root: string, name: string, contents: string) {
  const path = join(root, name);
  let fd: number | undefined;
  const publish = (): StateFileReplacement['kind'] => {
    if (basename(name) !== name) return 'not-replaced';
    try {
      const file = lstatSync(path, { throwIfNoEntry: false });
      if (file && (!file.isFile() || file.nlink !== 1)) return 'not-replaced';
      return replaceStateFileSync(
        { path, contents, mode: 0o600 },
        {
          ...nodeStateFileSystem,
          renameSync(from, to) {
            fd = openSync(from, constants.O_RDWR | constants.O_NOFOLLOW);
            nodeStateFileSystem.renameSync(from, to);
          },
        },
      ).kind;
    } catch {
      return 'not-replaced';
    }
  };
  return {
    kind: publish(),
    correct(failure: string): boolean {
      if (fd === undefined) return false;
      try {
        const owned = fstatSync(fd);
        const visible = lstatSync(path);
        if (owned.nlink !== 1 || owned.dev !== visible.dev || owned.ino !== visible.ino)
          return false;
        ftruncateSync(fd, 0);
        writeAllSync(fd, failure);
        fsyncSync(fd);
        return true;
      } catch {
        return false;
      }
    },
    [Symbol.dispose]() {
      if (fd !== undefined) closeSync(fd);
    },
  };
}
