import { describe, expect, it } from 'vitest';

import { checkDocsStyle } from './check-docs-style.ts';
import { matching } from '../../tests/matchers.js';

const headingsIn = (file: string, source: string) =>
  checkDocsStyle(file, source).map(({ line, message }) => ({ line, message }));

describe('docs style: headings use sentence case', () => {
  it('refuses a heading that capitalizes a common word after its first word', () => {
    expect(headingsIn('docs/a.md', '# Intro\n\n## Run From The Repository\n')).toEqual([
      {
        line: 3,
        message: matching.stringContaining('capitalizes "From", "The", "Repository"'),
      },
    ]);
  });

  it('refuses a front matter title in title case and names its line', () => {
    expect(
      headingsIn('docs/a.md', '---\ntitle: Quick Start\nsidebar:\n  order: 1\n---\n\nText.\n'),
    ).toEqual([
      { line: 2, message: matching.stringContaining('heading "Quick Start" capitalizes "Start"') },
    ]);
  });

  it('accepts proper names, acronyms, names with an inner capital and words in inline code', () => {
    expect(
      headingsIn(
        'docs/a.md',
        [
          '# Connect Coinbase Advanced Trade over MCP and the CLI',
          '## Cloudflare Tunnel with a Cloudflare Access policy',
          '## Pass agent IDs over a WebSocket on Windows',
          '## Run `stendar Doctor` from a Stendar Corp build',
          '### 1. Check the tarball',
          '',
        ].join('\n'),
      ),
    ).toEqual([]);
  });

  it('reads no heading inside a fenced code block', () => {
    expect(headingsIn('docs/a.md', '# Setup\n\n```sh\n# Not A Heading\n```\n')).toEqual([]);
  });
});
