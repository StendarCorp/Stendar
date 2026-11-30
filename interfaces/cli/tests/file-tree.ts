import { lstatSync, readdirSync, readFileSync, readlinkSync } from 'node:fs';
import path from 'node:path';

export const treeEntries = (root: string, prefix = ''): string[] =>
  readdirSync(root)
    .flatMap((name) => {
      const entry = path.join(prefix, name);
      const info = lstatSync(path.join(root, name));
      return info.isDirectory() && !info.isSymbolicLink()
        ? [entry, ...treeEntries(path.join(root, name), entry)]
        : [entry];
    })
    .sort();

export const treeSnapshot = (root: string): string[] =>
  treeEntries(root).map((entry) => {
    const location = path.join(root, entry);
    const info = lstatSync(location);
    if (info.isSymbolicLink()) return `${entry} -> ${readlinkSync(location)}`;
    return info.isDirectory() ? entry : `${entry}: ${readFileSync(location, 'utf8')}`;
  });
