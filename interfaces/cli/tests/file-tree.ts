import { lstatSync, readdirSync, readFileSync, readlinkSync, type Stats } from 'node:fs';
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

const irregularWord = (info: Stats): string | undefined => {
  if (info.isFile() || info.isDirectory()) return undefined;
  if (info.isFIFO()) return 'a named pipe';
  if (info.isSocket()) return 'a socket';
  return 'a device';
};

export const treeSnapshot = (root: string): string[] =>
  treeEntries(root).map((entry) => {
    const location = path.join(root, entry);
    const info = lstatSync(location);
    if (info.isSymbolicLink()) return `${entry} -> ${readlinkSync(location)}`;
    if (info.isDirectory()) return entry;
    const irregular = irregularWord(info);
    return `${entry}: ${irregular ?? readFileSync(location, 'utf8')}`;
  });
