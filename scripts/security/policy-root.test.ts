import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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

  it('limits root bytes, permits the shared skills and rejects alternate loaders', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'agent-context-'));
    const tracked = [
      'AGENTS.md',
      'CLAUDE.md',
      '.agents/skills/a/SKILL.md',
      '.claude/skills',
      '.claude/agents/comment-sicko.md',
      'docs/guide.md',
      '.agents/third-party/example/LICENSE',
    ];
    try {
      mkdirSync(path.join(root, '.claude'));
      symlinkSync('../.agents/skills', path.join(root, '.claude/skills'));
      writeFileSync(path.join(root, 'AGENTS.md'), 'é'.repeat(1536));
      writeFileSync(path.join(root, 'CLAUDE.md'), '@AGENTS.md\n');
      expect(agentContextIssues(root, tracked)).toEqual([]);
      writeFileSync(path.join(root, 'AGENTS.md'), 'See @docs/guide.md for the full policy.');
      expect(agentContextIssues(root, tracked)).toContain(
        'Use Markdown links instead of @ imports in AGENTS.md',
      );
      writeFileSync(path.join(root, 'AGENTS.md'), 'See [the guide](docs/guide.md).');
      writeFileSync(path.join(root, 'CLAUDE.md'), '@AGENTS.md' + ' '.repeat(4096));
      expect(agentContextIssues(root, tracked)).toContain('CLAUDE.md must import AGENTS.md');
      rmSync(path.join(root, '.claude/skills'));
      symlinkSync('other', path.join(root, '.claude/skills'));
      writeFileSync(path.join(root, 'AGENTS.md'), 'é'.repeat(1537));
      writeFileSync(path.join(root, 'CLAUDE.md'), '@docs/guide.md');
      const extras = [
        'pkg/AGENTS.md',
        'AGENTS.override.md',
        'pkg/.claude/skills',
        'pkg/.agents/skills/a/SKILL.md',
        '.agents/skills/a/.cursor/rules/x.mdc',
        '.cursor/rules/a.mdc',
        'pkg/.claude/rules/review.md',
        'pkg/CLAUDE.md',
        'pkg/.github/copilot-instructions.md',
      ];
      const issues = agentContextIssues(root, [...tracked, ...extras]);
      expect(issues).toContain(
        'AGENTS.md must contain instructions within 3072 UTF-8 bytes (found 3074)',
      );
      expect(issues).toContain('CLAUDE.md must import AGENTS.md');
      expect(issues).toContain('.claude/skills must link to ../.agents/skills');
      for (const extra of extras)
        expect(issues).toContain(`Unexpected instruction loader: ${extra}`);
      rmSync(path.join(root, 'AGENTS.md'));
      symlinkSync('CLAUDE.md', path.join(root, 'AGENTS.md'));
      expect(agentContextIssues(root, ['AGENTS.md'])).toEqual([
        'AGENTS.md must be a tracked regular file',
        'CLAUDE.md must be a tracked regular file',
        '.claude/skills must link to ../.agents/skills',
      ]);
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });
});
