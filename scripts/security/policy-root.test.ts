import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { parseDependencyConfiguration } from './ioc-rules.ts';
import { withoutRepositoryEnvironment } from './git-environment.ts';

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
  it('classifies every pnpm patch applied at install as a policy-sensitive path', () => {
    const patchPaths = stringEntriesOf(
      parseDependencyConfiguration(readRepoFile('pnpm-workspace.yaml')),
      'patchedDependencies',
    ).map((patchPath) => path.posix.normalize(patchPath));
    const protectedPaths = stringEntriesOf(
      JSON.parse(readRepoFile('scripts/security/policy-root.json')),
      'protectedPaths',
    );

    expect(patchPaths).not.toEqual([]);
    expect(
      patchPaths.filter(
        (patchPath) => !protectedPaths.some((glob) => path.posix.matchesGlob(patchPath, glob)),
      ),
    ).toEqual([]);
  });

  it('exposes one tracked agent policy at the repository root', () => {
    const policies = execFileSync(
      'git',
      ['ls-files', '-z', '--', ':(glob)**/AGENTS.md', ':(glob)**/AGENTS.override.md'],
      {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        env: withoutRepositoryEnvironment(process.env),
      },
    )
      .split('\0')
      .filter(Boolean);

    expect(policies).toEqual(['AGENTS.md']);
  });

  it('loads the root agent policy in Claude Code', () => {
    expect(readRepoFile('CLAUDE.md').trim()).toBe('@AGENTS.md');
  });
});
