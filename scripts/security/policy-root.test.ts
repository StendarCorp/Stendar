import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { parseDependencyConfiguration } from './ioc-rules.ts';
import { isPolicyRootPath } from './policy-root.ts';

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));

function readRepoFile(relativePath: string) {
  return readFileSync(path.join(REPO_ROOT, relativePath), 'utf8');
}

function stringEntriesOf(container: unknown, key: string): string[] {
  if (!container || typeof container !== 'object' || !(key in container)) {
    return [];
  }
  const value: unknown = Reflect.get(container, key);
  if (!value || typeof value !== 'object') {
    return [];
  }
  return Object.values(value).filter((entry): entry is string => typeof entry === 'string');
}

describe('policy-root inventory', () => {
  it('protects the agent settings, hook tree and shared compiler and test setup', () => {
    for (const file of [
      '.claude/settings.json',
      '.claude/hooks/session-start.sh',
      'tooling/typescript-config/base.json',
      'tests/isolated-home.ts',
    ]) {
      expect(isPolicyRootPath(file), file).toBe(true);
    }
  });

  it.each(['formal/drift.ts', 'formal/check.ts', 'formal/conformance/generate.ts'])(
    'classifies formal verification driver %s as policy-sensitive',
    (file) => {
      expect(isPolicyRootPath(file)).toBe(true);
    },
  );

  it('classifies every pnpm patch applied at install as a policy-sensitive path', () => {
    const patchPaths = stringEntriesOf(
      parseDependencyConfiguration(readRepoFile('pnpm-workspace.yaml')),
      'patchedDependencies',
    ).map((patchPath) => path.posix.normalize(patchPath));
    expect(patchPaths).not.toEqual([]);
    expect(patchPaths.filter((patchPath) => !isPolicyRootPath(patchPath))).toEqual([]);
  });
});
