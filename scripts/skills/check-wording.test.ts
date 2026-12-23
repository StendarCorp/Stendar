import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import { withoutRepositoryEnvironment } from '../security/git-environment.ts';

import { findForbiddenInstructionNames, findForbiddenWording } from './check-wording.ts';

const checkScript = fileURLToPath(new URL('./check-wording.ts', import.meta.url));
const repositoryRoot = fileURLToPath(new URL('../..', import.meta.url));
const scratch: string[] = [];

afterEach(() => {
  for (const path of scratch.splice(0)) rmSync(path, { recursive: true, force: true });
});

function repository(forbiddenNames: string[]): {
  root: string;
  write: (path: string, content: string) => void;
  track: () => void;
} {
  const root = mkdtempSync(join(tmpdir(), 'check-wording-test-'));
  scratch.push(root);
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: root, env: withoutRepositoryEnvironment(process.env) });
  git('init', '-q');
  const write = (path: string, content: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  };
  write(
    '.agents/pstack.json',
    `${JSON.stringify({
      repository: 'https://example.invalid/pstack.git',
      ref: 'main',
      subdirectory: 'pstack',
      commit: '0'.repeat(40),
      version: '0.0.0',
      files: [],
      exclude: [],
      skills: [],
      forbiddenNames,
    })}\n`,
  );
  return {
    root,
    write,
    track: () => {
      git('add', '-A');
    },
  };
}

describe('agent instruction wording check', () => {
  it('finds a forbidden name in a tracked agent instruction, but not in provenance records or other files', () => {
    const repo = repository(['cursor']);
    repo.write('AGENTS.md', 'Run it in Cursor.\n');
    repo.write('.github/pull_request_template.md', 'Describe the change.\n');
    repo.write('.agents/patches/alpha.patch', '-Cursor\n+Claude Code\n');
    repo.write('notes.md', 'Cursor\n');
    repo.track();

    expect(findForbiddenInstructionNames(repo.root)).toEqual([
      { file: 'AGENTS.md', name: 'cursor' },
    ]);
  });

  it('reads the file a tracked instruction link points at inside the repository', () => {
    const repo = repository(['cursor']);
    repo.write('AGENTS.md', 'Read the linked notes.\n');
    repo.write('notes/outside.md', 'Run it in Cursor.\n');
    mkdirSync(join(repo.root, '.claude/agents'), { recursive: true });
    symlinkSync('../../notes/outside.md', join(repo.root, '.claude/agents/linked.md'));
    repo.track();

    for (const find of [findForbiddenInstructionNames, findForbiddenWording]) {
      expect(find(repo.root)).toEqual([{ file: '.claude/agents/linked.md', name: 'cursor' }]);
    }
  });

  it('refuses a link among the vendored files instead of reading what it points at', () => {
    const repo = repository(['cursor']);
    repo.write('AGENTS.md', 'Read the linked notes.\n');
    repo.write('notes/outside.md', 'Run it in Cursor.\n');
    mkdirSync(join(repo.root, '.agents/docs'), { recursive: true });
    symlinkSync('../../notes/outside.md', join(repo.root, '.agents/docs/linked.md'));
    repo.track();

    expect(() => findForbiddenInstructionNames(repo.root)).toThrow(
      'these are links or something else: .agents/docs/linked.md.',
    );
  });

  it('refuses a linked manifest and a linked .agents folder by name', () => {
    for (const [link, target] of [
      ['.agents/pstack.json', '../elsewhere/pstack.json'],
      ['.agents', 'elsewhere'],
    ] as const) {
      const repo = repository(['cursor']);
      repo.write('AGENTS.md', 'Read the notes.\n');
      repo.write('elsewhere/pstack.json', 'not JSON');
      rmSync(join(repo.root, link), { recursive: true });
      symlinkSync(target, join(repo.root, link));
      repo.track();

      for (const find of [findForbiddenWording, findForbiddenInstructionNames]) {
        expect(() => find(repo.root)).toThrow(
          `.agents may hold only files and folders, and these are links or something else: ${link}.`,
        );
      }
    }
  });

  it('refuses to pass when git lists no tracked AGENTS.md', () => {
    const repo = repository(['cursor']);
    repo.write('AGENTS.md', 'Run it in Cursor.\n');

    expect(() => findForbiddenInstructionNames(repo.root)).toThrow(/no tracked AGENTS.md/);
  });

  it('exits non-zero and names the file when an agent instruction names a forbidden tool', () => {
    const repo = repository(['bugbot']);
    repo.write('AGENTS.md', 'Review it.\n');
    repo.write('CLAUDE.md', 'Ask Bugbot to review.\n');
    repo.track();

    const run = spawnSync(process.execPath, [checkScript], {
      cwd: repo.root,
      encoding: 'utf8',
      env: withoutRepositoryEnvironment(process.env),
    });

    expect(run.status).toBe(1);
    expect(run.stderr).toContain('CLAUDE.md: uses "bugbot"');
  });

  it('keeps the agent instructions and vendored skills free of every forbidden name and phrase', () => {
    expect(findForbiddenWording(repositoryRoot)).toEqual([]);
  });
});
