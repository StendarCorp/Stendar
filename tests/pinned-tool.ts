import { chmodSync, copyFileSync, mkdtempSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { isPinned, pinnedTools } from '../scripts/security/pinned-tools.ts';

const copies = new Map<string, string>();

const privateCopy = (name: keyof typeof pinnedTools): string => {
  const { path, sha256 } = pinnedTools[name].locate();
  const copy = join(mkdtempSync(join(homedir(), `${name}-`)), basename(path));
  try {
    copyFileSync(path, copy);
  } catch (cause) {
    throw new Error(
      `${name} is not ready and tests never download it. Run corepack pnpm run tools:ready.`,
      { cause },
    );
  }
  if (!isPinned(readFileSync(copy), sha256))
    throw new Error(`${path} is not the pinned ${name}. Run corepack pnpm run tools:ready.`);
  chmodSync(copy, 0o500);
  return copy;
};

export const pinnedTool = (name: keyof typeof pinnedTools): string => {
  const copy = copies.get(name) ?? privateCopy(name);
  copies.set(name, copy);
  return copy;
};
