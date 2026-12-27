import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import process from 'node:process';

import { afterEach, describe, expect, it } from 'vitest';

import {
  checkDocsStyle,
  docsAddress,
  findDocsStyleViolations,
  misaddressedDocsLinks,
  unlinkedDocsPages,
} from './check-docs-style.ts';
import { withoutRepositoryEnvironment } from '../security/git-environment.ts';
import { matching } from '../../tests/matchers.js';

const headingsIn = (source: string) =>
  checkDocsStyle({ file: 'docs/a.md', source }).map(({ line, message }) => ({ line, message }));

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
  it('refuses a heading that capitalizes a common word after its first word, and names the way to comply', () => {
    expect(headingsIn('# Intro\n\n## Run From The Repository\n')).toEqual([
      { line: 3, message: matching.stringContaining('capitalizes "From", "The", "Repository"') },
    ]);
    expect(headingsIn('# Run From here\n')[0]?.message).toContain(
      'use sentence case (see .agents/skills/unslop/SKILL.md#unslop), or add a proper name to properNames in scripts/open-source/check-docs-style.ts',
    );
  });

  it('refuses a capitalized two-letter word that ends in s', () => {
    expect(headingsIn('# What Is Stendar\n\n## Run As root\n\n## About Us\n')).toEqual([
      { line: 1, message: matching.stringContaining('capitalizes "Is"') },
      { line: 3, message: matching.stringContaining('capitalizes "As"') },
      { line: 5, message: matching.stringContaining('capitalizes "Us"') },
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

  it('reads a block scalar title', () => {
    expect(headingsIn('---\ntitle: >-\n  Quick Start\n---\n')).toEqual([
      { line: 2, message: matching.stringContaining('heading "Quick Start"') },
    ]);
  });

  it('leaves a YAML comment out of the title', () => {
    expect(headingsIn('---\ntitle: Quick start # Old Name\n---\n')).toEqual([]);
  });

  it('reads no title after the front matter block ends', () => {
    expect(
      headingsIn('---\nsidebar:\n  order: 1\n---\n\n```yaml\ntitle: Not A Title\n```\n'),
    ).toEqual([]);
  });

  it('finds a front matter block whose lines end in a bare carriage return', () => {
    expect(headingsIn('---\rtitle: Quick Start\r---\r\rText.\r')).toEqual([
      { line: 2, message: matching.stringContaining('heading "Quick Start"') },
    ]);
  });
});

describe('docs style: user documentation distinguishes agents and clients', () => {
  const page = 'docs/src/content/docs/guides/a.md';
  const violationsIn = (file: string, source: string) =>
    checkDocsStyle({ file, source }).map(({ line, message }) => ({ line, message }));

  it('refuses "SI agent" in a front matter title, a heading, a paragraph and link text, and names the terms to use', () => {
    expect(
      violationsIn(
        page,
        [
          '---',
          'title: Give an SI agent a key',
          '---',
          '',
          '## An SI agent computer',
          '',
          'Never give a key to an SI agent.',
          '',
          '[SI agents](/guides/b/) explains it.',
          '',
        ].join('\n'),
      ),
    ).toEqual([
      {
        line: 2,
        message: matching.stringContaining(
          'Use "agent" for the model and "agent client" or "client" for the program. Quote "SI agent" in a code span or block quote only when reproducing program output.',
        ),
      },
      { line: 5, message: matching.stringContaining('Quote "SI agent"') },
      { line: 7, message: matching.stringContaining('Quote "SI agent"') },
      { line: 9, message: matching.stringContaining('Quote "SI agents"') },
    ]);
  });

  it.each(['AI agent', 'AI client', 'SI clients', 'SI chat', 'super intelligence'])(
    'rejects the outdated label "%s" in prose',
    (label) => {
      expect(violationsIn(page, `Learn about ${label}.`)).toHaveLength(1);
    },
  );

  it('names the line of the match inside a paragraph, also when the words break across lines', () => {
    expect(
      violationsIn(page, 'First line.\nSecond line with an SI\nagent.\n').map(({ line }) => line),
    ).toEqual([2]);
  });

  it('accepts "agent client", "client", "agent", code spans, code blocks, table cells and block quotes, also inside a list', () => {
    expect(
      violationsIn(
        page,
        [
          'An agent client runs the agent. You can restart the client.',
          '',
          'The prompt says `An SI agent may have started this command.`',
          '',
          '```text',
          'An SI agent may have started this command.',
          '```',
          '',
          '| Step |',
          '| ---- |',
          '| If no SI agent controls this computer. |',
          '',
          '> An SI agent on that computer can tap Approve.',
          '',
          '- > An SI agent may tap.',
          '',
        ].join('\n'),
      ),
    ).toEqual([]);
  });

  it('refuses "SI agent" in the root user documents and in a package README', () => {
    for (const file of ['README.md', 'SECURITY.md', 'CONTRIBUTING.md', 'interfaces/cli/README.md'])
      expect(violationsIn(file, 'Never give a key to an SI agent.\n'), file).toEqual([
        { line: 1, message: matching.stringContaining('Quote "SI agent"') },
      ]);
  });

  it('leaves the engineering policy and other contributor files to their own wording', () => {
    for (const file of ['AGENTS.md', 'formal/notes.md'])
      expect(violationsIn(file, 'The maintainers work with SI agents.\n'), file).toEqual([]);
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

const urlOf = (host: string, path = '/', scheme = 'https:'): string =>
  [scheme, '', host].join('/') + path;

const siteConfiguration = {
  'docs/astro.config.ts': `export default defineConfig({\n  site: '${urlOf('docs.stendar.com', '')}',\n});\n`,
  'docs/wrangler.toml': 'name = "stendar-docs"\n',
};

describe('docs style: the docs overview links every docs page', () => {
  const pages = [
    'docs/src/content/docs/index.md',
    'docs/src/content/docs/getting-started/index.md',
    'docs/src/content/docs/guides/mcp.md',
    'docs/src/content/docs/guides/remote-agents.mdx',
  ];

  it('accepts an overview that links each page by its absolute or relative route, by reference, with or without a fragment or trailing slash', () => {
    expect(
      unlinkedDocsPages({
        pages,
        overviewSource:
          '- [Quick start](./getting-started/)\n- [MCP](/guides/mcp#setup)\n- [Remote][remote]\n\n[remote]: guides/remote-agents\n',
      }),
    ).toEqual([]);
  });

  it('names each page the overview does not link and the file to add it to', () => {
    expect(unlinkedDocsPages({ pages, overviewSource: '- [MCP](/guides/mcp/)\n' })).toEqual([
      {
        file: 'docs/src/content/docs/index.md',
        line: 1,
        message: matching.stringContaining(
          'links no page at /getting-started/, which docs/src/content/docs/getting-started/index.md serves; add a line that links it to docs/src/content/docs/index.md',
        ),
      },
      {
        file: 'docs/src/content/docs/index.md',
        line: 1,
        message: matching.stringContaining('/guides/remote-agents/'),
      },
    ]);
  });

  it('reads a malformed link or an encoded path without failing', () => {
    expect(
      unlinkedDocsPages({
        pages: ['docs/src/content/docs/index.md', 'docs/src/content/docs/guides/über.md'],
        overviewSource:
          '[bad](http://exa mple.com/)\n\n[escape](/guides/%ZZ/)\n\n[Über](/guides/%C3%BCber/)\n',
      }),
    ).toEqual([]);
  });

  it('counts neither an image nor a link to another site as linking a page', () => {
    expect(
      unlinkedDocsPages({
        pages: ['docs/src/content/docs/index.md', 'docs/src/content/docs/guides/mcp.md'],
        overviewSource: '![MCP](/guides/mcp/)\n\n[MCP](https://example.com/guides/mcp/)\n',
      }),
    ).toEqual([
      {
        file: 'docs/src/content/docs/index.md',
        line: 1,
        message: matching.stringContaining('/guides/mcp/'),
      },
    ]);
  });

  it('reports a tracked docs page that the tracked overview does not link', () => {
    const root = repositoryWith({
      'README.md': '# Stendar\n',
      ...siteConfiguration,
      'docs/src/content/docs/index.md': '# Overview\n\n- [MCP](/guides/mcp/)\n',
      'docs/src/content/docs/guides/mcp.md': '# MCP\n',
      'docs/src/content/docs/guides/cli.md': '# CLI\n',
    });
    expect(findDocsStyleViolations(root)).toEqual([
      {
        file: 'docs/src/content/docs/index.md',
        line: 1,
        message: matching.stringContaining('/guides/cli/'),
      },
    ]);
  });

  it('fails when docs pages are tracked without the overview, so the link check never passes on nothing', () => {
    const root = repositoryWith({
      'README.md': '# Stendar\n',
      'docs/src/content/docs/guides/mcp.md': '# MCP\n',
    });
    expect(() => findDocsStyleViolations(root)).toThrow(
      'no tracked docs/src/content/docs/index.md',
    );
  });

  it('ignores files outside the docs pages', () => {
    expect(
      unlinkedDocsPages({ pages: ['README.md', 'docs/README.md'], overviewSource: '' }),
    ).toEqual([]);
  });
});

describe('docs style: a user documentation paragraph holds at most 1,200 characters', () => {
  const letters = (length: number) => 'a'.repeat(length);
  const violationsIn = (file: string, source: string) =>
    checkDocsStyle({ file, source }).map(({ line, message }) => ({ line, message }));

  it('refuses a longer paragraph on a docs page and names its line and length', () => {
    expect(
      violationsIn('docs/src/content/docs/guides/a.md', `# Guide\n\n${letters(1201)}\n`),
    ).toEqual([
      {
        line: 3,
        message: matching.stringContaining(
          'paragraph has 1201 characters, more than the 1200 a user documentation paragraph may hold; split it into shorter paragraphs, steps, a list or a table',
        ),
      },
    ]);
  });

  it('accepts a paragraph of exactly 1,200 characters', () => {
    expect(violationsIn('README.md', `${letters(1200)}\n`)).toEqual([]);
  });

  it('counts the characters of inline code in a paragraph', () => {
    expect(violationsIn('README.md', `${letters(1190)} \`${letters(10)}\`\n`)).toEqual([
      { line: 1, message: matching.stringContaining('paragraph has 1201 characters') },
    ]);
  });

  it('counts a character outside the basic plane once', () => {
    expect(violationsIn('README.md', `${'\u{1F512}'.repeat(1200)}\n`)).toEqual([]);
  });

  it('measures each list item on its own', () => {
    expect(
      violationsIn('SECURITY.md', `Lead:\n\n- ${letters(1000)}\n- ${letters(1000)}\n`),
    ).toEqual([]);
  });

  it('leaves paragraphs outside the docs site, README, CONTRIBUTING and SECURITY unmeasured', () => {
    expect(violationsIn('AGENTS.md', `${letters(1300)}\n`)).toEqual([]);
    expect(violationsIn('sdk/core/README.md', `${letters(1300)}\n`)).toEqual([]);
  });
});

describe('docs style: links to the docs site use the address that the site setting in docs/astro.config.ts owns', () => {
  const address = docsAddress({
    siteSource: siteConfiguration['docs/astro.config.ts'],
    pagesSource: siteConfiguration['docs/wrangler.toml'],
  });
  const pages = [
    'docs/src/content/docs/index.md',
    'docs/src/content/docs/getting-started/index.md',
    'docs/src/content/docs/guides/mcp.md',
  ];
  const linksIn = (...links: readonly string[]) =>
    misaddressedDocsLinks({
      address,
      pages,
      texts: [{ file: 'src/a.ts', source: links.join('\n') }],
    }).map(({ line, message }) => ({ line, message }));
  const owned = 'the address that the `site` setting in docs/astro.config.ts owns';

  it('accepts the owned address, third-party sites whose paths match a docs route, and reserved example hosts', () => {
    expect(
      linksIn(
        urlOf('docs.stendar.com', '/guides/mcp/'),
        urlOf('starlight.astro.build', '/getting-started/'),
        urlOf('github.com', '/StendarCorp/Stendar/blob/main/README.md'),
        urlOf('github.com', '/withastro/starlight/tree/main/docs/src/content/docs'),
        urlOf('github.com', '/someone/fork/blob/main/docs/src/content/docs/guides/mcp.md'),
        urlOf('example.com', '/guides/mcp/'),
        urlOf('docs.invalid', '/guides/mcp/'),
      ),
    ).toEqual([]);
  });

  it('refuses the Cloudflare Pages address and its preview addresses in any letter case, and names the owned address of the same page', () => {
    expect(
      linksIn(
        `see ${urlOf('stendar-docs.pages.dev', '/guides/mcp/')}.`,
        urlOf('abc.stendar-docs.pages.dev'),
        urlOf('STENDAR-DOCS.PAGES.DEV', '/guides/mcp/', 'HTTPS:'),
      ),
    ).toEqual([
      {
        line: 1,
        message: matching.stringContaining(
          `a Cloudflare Pages address of the docs site; link ${urlOf('docs.stendar.com', '/guides/mcp/')} instead, ${owned}`,
        ),
      },
      { line: 2, message: matching.stringContaining(urlOf('abc.stendar-docs.pages.dev', '')) },
      { line: 3, message: matching.stringContaining('a Cloudflare Pages address') },
    ]);
  });

  it('refuses a docs page on another host of the same domain, so a copy of a former address fails', () => {
    expect(
      linksIn(urlOf('stendar.com', '/guides/mcp/#setup'), urlOf('old-docs.stendar.com')),
    ).toEqual([
      {
        line: 1,
        message: matching.stringContaining(
          `links the docs page /guides/mcp/ on stendar.com; link ${urlOf('docs.stendar.com', '/guides/mcp/#setup')} instead`,
        ),
      },
    ]);
  });

  it('refuses a link to the source of a docs page in the Stendar repository on GitHub, and names the page on the docs site without its GitHub anchor', () => {
    expect(
      linksIn(
        urlOf(
          'github.com',
          '/StendarCorp/Stendar/blob/main/docs/src/content/docs/guides/mcp.md#L10',
        ),
        urlOf('github.com', '/stendarcorp/stendar/tree/main/docs/src/content/docs'),
        urlOf(
          'www.github.com',
          '/StendarCorp/Stendar/blob/feat/a/docs/src/content/docs/guides/mcp.md',
        ),
        urlOf('github.com', '/StendarCorp/Stendar/blob/main/docs/astro.config.ts'),
      ),
    ).toEqual([
      {
        line: 1,
        message: matching.stringContaining(
          `links the source of the docs page /guides/mcp/ on GitHub; link ${urlOf('docs.stendar.com', '/guides/mcp/')} instead,`,
        ),
      },
      { line: 2, message: matching.stringContaining('the docs page / on GitHub') },
      { line: 3, message: matching.stringContaining('the docs page /guides/mcp/ on GitHub') },
    ]);
  });

  it('numbers the lines of many refused links in one file in linear time', () => {
    const started = performance.now();
    const refused = linksIn(
      ...Array.from({ length: 50_000 }, () => urlOf('stendar-docs.pages.dev')),
    );
    expect(refused).toHaveLength(50_000);
    expect(refused.at(-1)?.line).toBe(50_000);
    expect(performance.now() - started).toBeLessThan(2000);
  });
  it('numbers many refused links on one line in linear time', () => {
    const started = performance.now();
    const refused = misaddressedDocsLinks({
      address,
      pages,
      texts: [
        {
          file: 'src/a.ts',
          source: `\n${Array.from({ length: 50_000 }, () => urlOf('stendar-docs.pages.dev')).join(' ')} ${'x'.repeat(10_000_000)}\n`,
        },
      ],
    });
    expect(refused).toHaveLength(50_000);
    expect(refused.every(({ line }) => line === 2)).toBe(true);
    expect(performance.now() - started).toBeLessThan(2000);
  });

  it('leaves the punctuation that ends a sentence or wraps emphasis out of the link, so the advice names a real page', () => {
    expect(linksIn(`_${urlOf('stendar-docs.pages.dev', '/guides/mcp/')}_~.`)).toEqual([
      {
        line: 1,
        message: matching.stringContaining(
          `link ${urlOf('docs.stendar.com', '/guides/mcp/')} instead,`,
        ),
      },
    ]);
  });

  it('reads a link that holds a long run of punctuation in linear time', () => {
    const started = performance.now();
    expect(linksIn(`${urlOf('elsewhere.dev', '/a')}${'.'.repeat(200_000)}b`)).toEqual([]);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it('refuses the docs site over plain http', () => {
    expect(linksIn(urlOf('docs.stendar.com', '/guides/mcp/', 'http:'))).toEqual([
      { line: 1, message: matching.stringContaining('links the docs site over http') },
    ]);
  });

  it('reads malformed and unusual addresses without failing', () => {
    expect(
      linksIn(
        urlOf('elsewhere.dev', '/%ZZ'),
        urlOf('elsewhere.dev', '/a%E0%A4'),
        urlOf('elsewhere.dev', '//%5B/'),
        urlOf('elsewhere.dev', '//a:99999/'),
        urlOf('stendar.com', '/%ZZ/'),
        urlOf('github.com', '/a/b/blob/main/docs/src/content/docs/%ZZ.md'),
      ),
    ).toEqual([]);
    expect(linksIn(urlOf('stendar-docs.pages.dev', '//a:99999/'))).toEqual([
      { line: 1, message: matching.stringContaining('a Cloudflare Pages address') },
    ]);
  });

  it('fails when the site address or the Pages project name is missing, so no link passes unchecked', () => {
    expect(() =>
      docsAddress({ siteSource: 'export default {};\n', pagesSource: 'name = "a"\n' }),
    ).toThrow('docs/astro.config.ts sets no site address');
    expect(() =>
      docsAddress({ siteSource: siteConfiguration['docs/astro.config.ts'], pagesSource: '' }),
    ).toThrow('docs/wrangler.toml names no Cloudflare Pages project');
  });

  it('reads a site setting in double quotes without a trailing comma', () => {
    expect(
      docsAddress({
        siteSource: `  site: "${urlOf('docs.stendar.com', '')}"\n`,
        pagesSource: 'name = "stendar-docs"\n',
      }).site.host,
    ).toBe('docs.stendar.com');
  });

  const linkedRepository = {
    'README.md': '# Stendar\n',
    'docs/src/content/docs/index.md': '# Overview\n',
    'src/connector.ts': `export const guide = '${urlOf('stendar-docs.pages.dev')}';\n`,
    'assets/logo.png': `\u0000${urlOf('stendar-docs.pages.dev')}`,
  };

  it('scans every tracked text file and skips binary files', () => {
    expect(
      findDocsStyleViolations(repositoryWith({ ...linkedRepository, ...siteConfiguration })),
    ).toEqual([
      {
        file: 'src/connector.ts',
        line: 1,
        message: matching.stringContaining('a Cloudflare Pages address'),
      },
    ]);
  });

  it('skips a tracked file whose folder the working tree replaced with a file', () => {
    const root = repositoryWith({ ...siteConfiguration, ...linkedRepository, 'sub/f.txt': 'x\n' });
    rmSync(join(root, 'sub'), { recursive: true });
    writeFileSync(join(root, 'sub'), 'now a file\n');
    expect(findDocsStyleViolations(root).map(({ file }) => file)).toEqual(['src/connector.ts']);
  });

  it('fails when docs pages are tracked without the site configuration', () => {
    expect(() => findDocsStyleViolations(repositoryWith(linkedRepository))).toThrow(
      'docs/astro.config.ts sets no site address',
    );
  });
});
