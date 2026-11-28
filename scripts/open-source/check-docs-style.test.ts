import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import process from 'node:process';

import { afterEach, describe, expect, it } from 'vitest';

import { checkDocsStyle, findDocsStyleViolations } from './check-docs-style.ts';
import { withoutRepositoryEnvironment } from '../security/git-environment.ts';
import { matching } from '../../tests/matchers.js';

const headingsIn = (source: string) =>
  checkDocsStyle('docs/a.md', source).map(({ line, message }) => ({ line, message }));

const repositories: string[] = [];

afterEach(() => {
  for (const repository of repositories.splice(0))
    rmSync(repository, { recursive: true, force: true });
});

function repositoryWith(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'stendar-docs-style-'));
  repositories.push(root);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  const env = withoutRepositoryEnvironment(process.env);
  execFileSync('git', ['init', '--quiet'], { cwd: root, env });
  execFileSync('git', ['add', '.'], { cwd: root, env });
  return root;
}

describe('docs style: headings use sentence case', () => {
  it('refuses a heading that capitalizes a common word after its first word', () => {
    expect(headingsIn('# Intro\n\n## Run From The Repository\n')).toEqual([
      { line: 3, message: matching.stringContaining('capitalizes "From", "The", "Repository"') },
    ]);
  });

  it('refuses a capitalized common word after a proper name or inline code that opens the heading', () => {
    expect(headingsIn('# Stendar Docs\n\n## `stendar` Doctor\n')).toEqual([
      { line: 1, message: matching.stringContaining('capitalizes "Docs"') },
      { line: 3, message: matching.stringContaining('capitalizes "Doctor"') },
    ]);
  });

  it('accepts proper names, acronyms, single capital letters, names with an inner capital, inline code and numbered headings', () => {
    expect(
      headingsIn(
        [
          '# Connect Coinbase over MCP and the CLI',
          '## Cloudflare Tunnel with a Cloudflare Access policy',
          '## Pass agent IDs over a WebSocket on Windows',
          '## Run `stendar Doctor` from a Stendar Corp build',
          '## What can I do with plan A',
          '### 1. Check the tarball',
          '',
        ].join('\n'),
      ),
    ).toEqual([]);
  });

  it('reads no heading inside a fenced code block', () => {
    expect(headingsIn('# Setup\n\n```sh\n# Not A Heading\n```\n')).toEqual([]);
  });
});

describe('docs style: front matter titles use sentence case', () => {
  it('refuses a title-case title and names the line of its title key', () => {
    expect(
      headingsIn('---\ndescription: Quick Start guide\ntitle: Quick Start\n---\n\nText.\n'),
    ).toEqual([
      { line: 3, message: matching.stringContaining('heading "Quick Start" capitalizes "Start"') },
    ]);
  });

  it('reads a block scalar title and leaves out a YAML comment', () => {
    expect(headingsIn('---\ntitle: >-\n  Quick Start\n---\n')).toEqual([
      { line: 2, message: matching.stringContaining('heading "Quick Start"') },
    ]);
    expect(headingsIn('---\ntitle: Quick start # Old Name\n---\n')).toEqual([]);
  });

  it('reads the title only from the front matter block, whatever its line breaks', () => {
    expect(
      headingsIn('---\nsidebar:\n  order: 1\n---\n\n```yaml\ntitle: Not A Title\n```\n'),
    ).toEqual([]);
    expect(headingsIn('---\rtitle: Quick Start\r---\r\rText.\r')).toEqual([
      { line: 2, message: matching.stringContaining('heading "Quick Start"') },
    ]);
  });
});

describe('docs style: tracked prose', () => {
  it('reads tracked Markdown and MDX files and skips agent skill folders', () => {
    const root = repositoryWith({
      'README.md': '# Stendar\n',
      'docs/page.mdx': '# Page Title\n',
      '.agents/skills/a/SKILL.md': '# Skill Title\n',
      '.claude/notes.md': '# Claude Title\n',
    });
    expect(findDocsStyleViolations(root)).toEqual([
      { file: 'docs/page.mdx', line: 1, message: matching.stringContaining('"Title"') },
    ]);
  });

  it('fails when the directory has no tracked README.md, so it never reads nothing and passes', () => {
    const root = repositoryWith({ 'docs/page.md': '# Page\n' });
    expect(() => findDocsStyleViolations(root)).toThrow('found no tracked README.md');
  });
});
