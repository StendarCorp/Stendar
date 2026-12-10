import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { parseDependencyConfiguration } from './ioc-rules.ts';
import { agentContextIssues } from './check-agent-context.ts';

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

  it('enforces the evaluated root budget and blocks alternate loaders', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'agent-context-'));
    const tracked = [
      'AGENTS.md',
      'CLAUDE.md',
      'docs/guide.md',
      '.agents/third-party/example/LICENSE',
    ];
    try {
      writeFileSync(path.join(root, 'AGENTS.md'), 'é'.repeat(61));
      writeFileSync(path.join(root, 'CLAUDE.md'), '@AGENTS.md\n');
      expect(agentContextIssues(root, tracked)).toEqual([]);
      writeFileSync(path.join(root, 'AGENTS.md'), 'é'.repeat(62));
      writeFileSync(path.join(root, 'CLAUDE.md'), '@docs/guide.md');
      const extras = [
        'pkg/AGENTS.md',
        'AGENTS.override.md',
        '.claude/skills',
        '.agents/skills/a/SKILL.md',
        '.cursor/rules/a.mdc',
        'pkg/.claude/rules/review.md',
        'pkg/CLAUDE.md',
      ];
      const issues = agentContextIssues(root, [...tracked, ...extras]);
      expect(issues).toContain(
        'AGENTS.md must contain instructions within 122 UTF-8 bytes (found 124)',
      );
      expect(issues).toContain('CLAUDE.md must import AGENTS.md');
      for (const extra of extras)
        expect(issues).toContain(`Unexpected instruction loader: ${extra}`);
      rmSync(path.join(root, 'AGENTS.md'));
      symlinkSync('CLAUDE.md', path.join(root, 'AGENTS.md'));
      expect(agentContextIssues(root, ['AGENTS.md'])).toEqual([
        'AGENTS.md must be a tracked regular file',
        'CLAUDE.md must be a tracked regular file',
      ]);
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });
});
