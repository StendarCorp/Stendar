import { execFileSync } from 'node:child_process';

const emptyTree = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

export function runGit(cwd: string, args: readonly string[], input?: string): Buffer {
  return execFileSync('git', args, {
    cwd,
    input,
    env: {
      PATH: process.env.PATH,
      LC_ALL: 'C',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_NO_REPLACE_OBJECTS: '1',
      GIT_ATTR_SOURCE: emptyTree,
    },
    maxBuffer: 64 * 1024 * 1024,
    stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
  });
}

const mergeSettings = [
  'core.attributesFile=/dev/null',
  'merge.default=text',
  'merge.directoryRenames=conflict',
  'merge.renameLimit=7000',
  'merge.renames=true',
  'merge.renormalize=false',
].flatMap((setting) => ['-c', setting]);

export function mergedTree(cwd: string, base: string, head: string): string | undefined {
  try {
    return runGit(cwd, [
      ...mergeSettings,
      'merge-tree',
      '--write-tree',
      '--no-messages',
      base,
      head,
    ])
      .toString('utf8')
      .trim();
  } catch (error) {
    if (error !== null && typeof error === 'object' && 'status' in error && error.status === 1)
      return undefined;
    throw error;
  }
}

export function pathsBetween(
  cwd: string,
  {
    base,
    head,
    merged,
  }: { readonly base: string; readonly head: string; readonly merged: string | undefined },
): readonly string[] {
  const between = (...revisions: readonly string[]) =>
    runGit(cwd, ['diff', '--no-renames', '--no-relative', '--name-only', '-z', ...revisions, '--'])
      .toString('utf8')
      .split('\0')
      .filter(Boolean);
  const landing = merged === undefined ? [] : between(base, merged);
  return [...new Set([...between(`${base}...${head}`), ...landing])];
}

export const touchedPaths = (cwd: string, base: string, head: string): readonly string[] =>
  pathsBetween(cwd, { base, head, merged: mergedTree(cwd, base, head) });
