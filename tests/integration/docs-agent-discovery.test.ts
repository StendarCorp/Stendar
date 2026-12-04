import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const docs = new URL('../../docs/', import.meta.url);
const previewOrigin = 'http://127.0.0.1:4321';

describe('built documentation for agents', () => {
  let outDir: string;
  const readOutput = (path: string) => readFileSync(join(outDir, path), 'utf8');

  beforeAll(() => {
    outDir = mkdtempSync(join(tmpdir(), 'stendar-docs-'));
    execFileSync(process.execPath, ['--run', 'astro', '--', 'build', '--outDir', outDir], {
      cwd: fileURLToPath(docs),
      timeout: 80000,
    });
  }, 90000);

  afterAll(() => {
    if (outDir) rmSync(outDir, { recursive: true, force: true });
  });

  it('indexes every published documentation page by the absolute address of its Markdown file on the docs site', () => {
    const index = readOutput('llms.txt');
    expect(index).toMatch(/^# Stendar Docs\n\n> /u);

    const links = [...index.matchAll(/^- \[.+?\]\(([^)]+)\)/gmu)].flatMap(
      (match) => match[1] ?? [],
    );
    for (const link of links) expect(link).toMatch(/^https:\/\/docs\.stendar\.com\/\S+\.md$/u);
    const markdownPaths = links.map((link) => new URL(link).pathname);
    const files = readdirSync(outDir, { recursive: true, encoding: 'utf8' })
      .filter((file) => file.endsWith('.md'))
      .map((file) => `/${file.replaceAll('\\', '/')}`);
    const sitemap = readOutput('sitemap-0.xml');
    const htmlPaths = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/gu)].flatMap((match) =>
      match[1] ? new URL(match[1]).pathname : [],
    );

    expect(htmlPaths.length).toBeGreaterThan(1);
    expect(markdownPaths.toSorted()).toEqual(files.toSorted());
    const alternatePaths = htmlPaths.map((path) => {
      const html = readOutput(`${path}index.html`);
      expect(html.match(/<link rel="describedby" href="([^"]+)"/u)?.[1], path).toBe('/llms.txt');
      const alternate = html.match(/<link rel="alternate" type="text\/markdown" href="([^"]+)"/u);
      expect(alternate?.[1], path).toBeDefined();
      const url = new URL(alternate?.[1] ?? '', previewOrigin);
      expect(url.origin).toBe(previewOrigin);
      expect(readOutput(url.pathname)).toMatch(/^# \S/u);
      return url.pathname;
    });
    expect(markdownPaths.toSorted()).toEqual(alternatePaths.toSorted());
  });

  it('files every published documentation page under a named topic in the agent index', () => {
    expect(readOutput('llms.txt')).not.toContain('## Other documentation');
  });

  it('names four topics in the agent index, opens the first with the overview, and lists no page twice', () => {
    const sections = readOutput('llms.txt')
      .split(/^## /mu)
      .slice(1)
      .map((section) => {
        const [label, ...lines] = section.split('\n');
        const pages = lines.flatMap((line) => {
          const link = /^- \[.+?\]\(([^)]+)\)/u.exec(line)?.[1];
          return link === undefined ? [] : [new URL(link).pathname];
        });
        return { label, pages };
      });
    expect(sections.map(({ label }) => label)).toEqual([
      'Install and connect an agent',
      'Set trading and approval controls',
      'Run Stendar outside the desktop',
      'Check security and fix problems',
    ]);
    expect(sections[0]?.pages[0]).toBe('/index.md');
    const pages = sections.flatMap((section) => section.pages);
    expect(pages.toSorted()).toEqual([...new Set(pages)].toSorted());
  });

  it('keeps code, tables, and warnings in the readable Markdown without site chrome', () => {
    const guide = readOutput('guides/financial-controls.md');
    expect(guide).not.toMatch(/^(?:---\n|:{3,}|<!DOCTYPE)/imu);
    expect(guide).toMatch(/^\| .*\|$/mu);
    expect(guide).toMatch(/^> \*\*What a card trusts \(Caution\)\*\*/mu);
    expect(guide).toMatch(/^```\w*\nstendar /mu);
    expect(guide).not.toContain('<nav');
  });

  it('keeps cross-page heading links on the Markdown mirrors', () => {
    const server = readOutput('guides/headless-server.md');
    const quickStart = readOutput('getting-started.md');
    const quickStartHtml = readOutput('getting-started/index.html');

    expect(server).toContain('](/getting-started.md#1-check-the-tarball)');
    expect(quickStart).toMatch(/^## 1\) Check the tarball$/mu);
    expect(quickStartHtml).toContain('id="1-check-the-tarball"');
  });
});
