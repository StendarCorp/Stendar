import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { parseDependencyConfiguration } from './ioc-rules.ts';
import { agentContextIssues } from './check-agent-context.ts';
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
  it('protects agent instruction paths and leaves neighboring documents outside the inventory', () => {
    for (const file of [
      'AGENTS.md',
      'CLAUDE.md',
      'docs/components/nested/AGENTS.md',
      'docs/components/nested/CLAUDE.md',
      '.github/components/AGENTS.md',
      'docs/.components/nested/CLAUDE.md',
      '.claude/commands/verify.md',
      '.claude/commands/nested/verify.md',
      '.claude/commands/.nested/verify.md',
      '.github/copilot-instructions.md',
      '.github/instructions/verify.instructions.md',
      '.github/instructions/nested/verify.instructions.md',
      '.github/instructions/.nested/verify.instructions.md',
    ]) {
      expect(isPolicyRootPath(file), file).toBe(true);
    }
    for (const file of [
      'docs/components/nested/AGENTS-guide.md',
      'docs/components/nested/CLAUDE-guide.md',
      '.claude/commands/verify.json',
      '.github/copilot-guide.md',
      '.github/instructions/nested/verify.md',
    ]) {
      expect(isPolicyRootPath(file), file).toBe(false);
    }
  });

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

describe('agent context limits', () => {
  let root: string;
  const tracked = ['AGENTS.md', 'CLAUDE.md', '.claude/skills'];

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'agent-context-'));
    mkdirSync(path.join(root, '.claude'));
    symlinkSync('../.agents/skills', path.join(root, '.claude/skills'));
    writeFileSync(path.join(root, 'AGENTS.md'), 'See [the guide](docs/guide.md).');
    writeFileSync(path.join(root, 'CLAUDE.md'), '@AGENTS.md\n');
  });
  afterEach(() => rmSync(root, { force: true, recursive: true }));

  it('counts root context in UTF-8 bytes', () => {
    writeFileSync(path.join(root, 'AGENTS.md'), 'é'.repeat(1536));
    expect(agentContextIssues(root, tracked)).toEqual([]);
    writeFileSync(path.join(root, 'AGENTS.md'), 'é'.repeat(1537));
    expect(agentContextIssues(root, tracked)).toEqual([
      'AGENTS.md must contain instructions within 3072 UTF-8 bytes (found 3074)',
    ]);
  });

  it('requires optional root references to be links', () => {
    writeFileSync(path.join(root, 'AGENTS.md'), 'See @docs/guide.md for the full policy.');
    expect(agentContextIssues(root, tracked)).toEqual([
      'Use Markdown links instead of @ imports in AGENTS.md',
    ]);
  });

  it.each([
    ['extra whitespace', '@AGENTS.md' + ' '.repeat(4096)],
    ['a different file', '@docs/guide.md'],
  ])('rejects %s in the Claude adapter', (_shape, contents) => {
    writeFileSync(path.join(root, 'CLAUDE.md'), contents);
    expect(agentContextIssues(root, tracked)).toEqual(['CLAUDE.md must import AGENTS.md']);
  });

  it('requires the Claude skill catalog to point to the shared skills', () => {
    rmSync(path.join(root, '.claude/skills'));
    symlinkSync('other', path.join(root, '.claude/skills'));
    expect(agentContextIssues(root, tracked)).toEqual([
      '.claude/skills must link to ../.agents/skills',
    ]);
  });

  it('allows on-demand skills and guides and refuses alternate instruction loaders', () => {
    const allowed = [
      '.agents/skills/a/SKILL.md',
      '.claude/agents/comment-sicko.md',
      'docs/guide.md',
      '.agents/third-party/example/LICENSE',
    ];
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
    expect(agentContextIssues(root, [...tracked, ...allowed, ...extras])).toEqual(
      extras.map((file) => `Unexpected instruction loader: ${file}`),
    );
  });

  it('requires tracked regular files for both root instructions', () => {
    rmSync(path.join(root, 'AGENTS.md'));
    symlinkSync('CLAUDE.md', path.join(root, 'AGENTS.md'));
    expect(agentContextIssues(root, ['AGENTS.md', '.claude/skills'])).toEqual([
      'AGENTS.md must be a tracked regular file',
      'CLAUDE.md must be a tracked regular file',
    ]);
  });
});
