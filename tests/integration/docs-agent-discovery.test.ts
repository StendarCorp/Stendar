import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { getStaticTOMLValue, parseTOML } from 'toml-eslint-parser';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import doctorCauses from '../../docs/src/generated/doctor-causes.json' with { type: 'json' };
import { markdown } from '../../docs/src/lib/reference-tables.ts';
import { onRequest } from '../../docs/functions/_middleware.ts';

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

  it('renders every registered Doctor cause exactly once on the HTML page and its Markdown mirror', () => {
    const names = doctorCauses.map(({ cause }) => cause).toSorted();
    const mirror = readOutput('guides/troubleshooting.md');
    const html = readOutput('guides/troubleshooting/index.html');
    const actual = markdown.parse(mirror).children.flatMap((table) =>
      table.type === 'table' &&
      table.children[0]?.children[0]?.children[0]?.type === 'text' &&
      table.children[0].children[0].children[0].value === 'Cause'
        ? table.children.slice(1).map((row) =>
            row.children.map((cell) =>
              markdown
                .stringify({
                  type: 'root',
                  children: [{ type: 'paragraph', children: cell.children }],
                })
                .trim(),
            ),
          )
        : [],
    );
    const expected = doctorCauses.map(({ cause, needsAction, step, secret }) => [
      `\`${cause}\``,
      needsAction ? 'Yes' : 'No',
      markdown.stringify(markdown.parse(step ?? 'None')).trim(),
      secret ? 'Yes' : 'No',
    ]);
    expect(actual.toSorted()).toEqual(expected.toSorted());
    const htmlRows = [
      ...html.matchAll(/<td><code(?: [^>]*)?>([a-z0-9_]+)<\/code><\/td>\s*<td>(?:Yes|No)<\/td>/gu),
    ].map((match) => match[1]);
    expect(htmlRows.toSorted()).toEqual(names);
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

describe('documentation HTTP responses', () => {
  const request = (path: string) => new Request(new URL(path, 'https://docs.stendar.com'));
  const publicSite = { DOCS_PUBLIC_LAUNCH: 'true' };
  const page = async () => new Response('docs', { headers: { 'cache-control': 'no-cache' } });

  it('serves the page in production and gates previews with the committed Pages configuration', async () => {
    const config = getStaticTOMLValue(
      parseTOML(readFileSync(new URL('wrangler.toml', docs), 'utf8')),
    );
    const isTable = (value: unknown): value is Record<string, unknown> =>
      typeof value === 'object' && value !== null && !Array.isArray(value);
    const visit = (environment: 'production' | 'preview') => {
      const target = isTable(config.env) ? config.env[environment] : undefined;
      const vars = isTable(target) && 'vars' in target ? target.vars : config.vars;
      const flag = isTable(vars) ? vars.DOCS_PUBLIC_LAUNCH : undefined;
      const env = typeof flag === 'string' ? { DOCS_PUBLIC_LAUNCH: flag } : {};
      return onRequest({ env, request: request('/'), next: page });
    };

    const production = await visit('production');
    expect(production.status).toBe(200);
    expect(await production.text()).toBe('docs');
    const preview = await visit('preview');
    expect(preview.status).toBe(403);
    expect(preview.headers.get('x-robots-tag')).toBe('noindex, nofollow');
  });

  it('keeps unpublished documentation private and outside browser caches', async () => {
    const response = await onRequest({ request: request('/'), next: page });
    expect(response.status).toBe(403);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('x-robots-tag')).toBe('noindex, nofollow');
    expect(response.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
  });

  it('serves public HTML with framing protection and preserves its revalidation policy', async () => {
    const response = await onRequest({ env: publicSite, request: request('/'), next: page });
    expect(await response.text()).toBe('docs');
    expect(response.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    expect(response.headers.get('content-security-policy')).toContain("'wasm-unsafe-eval'");
    expect(response.headers.get('content-security-policy')).toContain("worker-src 'self' blob:");
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('cache-control')).toBe('no-cache');
  });

  it.each(['common.1234abcd.css', 'ec.abc12.css', 'ec.abc12.js'])(
    'caches the fingerprinted asset %s for a year',
    async (file) => {
      const response = await onRequest({
        env: publicSite,
        request: request('/_astro/' + file),
        next: page,
      });
      expect(response.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    },
  );

  it('keeps error responses for missing assets out of the immutable cache', async () => {
    const next = async () => new Response(null, { status: 404 });
    const response = await onRequest({
      env: publicSite,
      request: request('/_astro/missing.1234abcd.css'),
      next,
    });
    expect(response.status).toBe(404);
    expect(response.headers.get('cache-control')).toBeNull();
  });
});
