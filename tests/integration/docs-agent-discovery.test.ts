import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  symlinkSync,
  writeFileSync,
  readFileSync,
  readdirSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { defaultTreeAdapter, parse, serialize, type DefaultTreeAdapterTypes } from 'parse5';
import { getStaticTOMLValue, parseTOML } from 'toml-eslint-parser';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { onRequest } from '../../docs/functions/_middleware.ts';
import { systemNow } from '../test-clock.ts';

const docs = new URL('../../docs/', import.meta.url);
const previewOrigin = 'http://127.0.0.1:4321';

function inlineScripts(node: DefaultTreeAdapterTypes.ParentNode): string[] {
  return node.childNodes.filter(defaultTreeAdapter.isElementNode).flatMap((element) => {
    if (element.tagName !== 'script') return inlineScripts(element);
    if (element.attrs.some(({ name }) => name === 'src')) return [];
    return [serialize(element)];
  });
}

describe('built documentation for agents', () => {
  let scratch: string;
  let outDir: string;
  const readOutput = (path: string) => readFileSync(join(outDir, path), 'utf8');

  beforeAll(() => {
    scratch = mkdtempSync(join(tmpdir(), 'stendar-docs-'));
    const project = join(scratch, 'docs');
    outDir = join(project, 'site');
    mkdirSync(project);
    symlinkSync(new URL('../node_modules', docs), join(scratch, 'node_modules'), 'junction');
    symlinkSync(new URL('node_modules', docs), join(project, 'node_modules'), 'junction');
    symlinkSync(new URL('scripts', docs), join(project, 'scripts'), 'junction');
    copyFileSync(new URL('package.json', docs), join(project, 'package.json'));
    const config = join(project, 'astro.config.mjs');
    const middleware = join(project, 'prerender-path.ts');
    writeFileSync(
      middleware,
      `
      import { writeFileSync } from 'node:fs';
      export const onRequest = (context, next) => {
        if (context.url.pathname === '/') writeFileSync(${JSON.stringify(join(scratch, 'module-url'))}, import.meta.url);
        return next();
      };
    `,
    );
    writeFileSync(
      config,
      `
      import site from ${JSON.stringify(new URL('astro.config.ts', docs).href)};
      export default { ...site, integrations: [...site.integrations, {
        name: 'prerender-location',
        hooks: { 'astro:config:setup': ({ addMiddleware }) => addMiddleware({
          order: 'pre', entrypoint: ${JSON.stringify(middleware)}
        }) }
      }] };
    `,
    );
    execFileSync(
      process.execPath,
      [
        '--run',
        'astro',
        '--',
        'build',
        '--root',
        join(fileURLToPath(docs), '.'),
        '--config',
        relative(fileURLToPath(docs), config),
        '--outDir',
        outDir,
      ],
      {
        cwd: project,
        timeout: 80000,
      },
    );
  }, 90000);

  afterAll(() => {
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  });

  it('allows only the reviewed inline scripts in the published documentation', async () => {
    const response = await onRequest({
      env: { DOCS_PUBLIC_LAUNCH: 'true' },
      request: new Request('https://docs.stendar.com/'),
      next: async () => new Response(readOutput('index.html')),
    });
    const policy = response.headers.get('content-security-policy') ?? '';
    const scripts = policy.split('; ').find((rule) => rule.startsWith('script-src '));
    const hashes = new Set<string>();
    for (const file of readdirSync(outDir, { recursive: true, encoding: 'utf8' })) {
      if (!file.endsWith('.html')) continue;
      for (const body of inlineScripts(parse(readOutput(file)))) {
        const digest = createHash('sha256').update(body).digest('base64');
        hashes.add(`'sha256-${digest}'`);
      }
    }
    expect(new Set(scripts?.match(/\S+/gu))).toEqual(
      new Set([
        'script-src',
        "'self'",
        "'wasm-unsafe-eval'",
        'https://static.cloudflareinsights.com',
        ...hashes,
      ]),
    );
  });

  it('publishes the private reporting channels at the docs security contact address', () => {
    const lines = readOutput('.well-known/security.txt').trim().split(/\r?\n/u);
    expect(lines.filter((line) => line.startsWith('Contact:'))).toEqual([
      'Contact: https://github.com/StendarCorp/Stendar/security/advisories/new',
      'Contact: mailto:security@stendar.com',
    ]);
    expect(lines).toContain('Canonical: https://docs.stendar.com/.well-known/security.txt');
    expect(lines).toContain('Policy: https://stendar.com/legal/security/');
    const expiry = lines.filter((line) => line.startsWith('Expires: '));
    expect(expiry).toHaveLength(1);
    const remaining = Date.parse(expiry[0]?.slice('Expires: '.length) ?? '') - systemNow();
    expect(remaining).toBeGreaterThan(0);
    expect(remaining).toBeLessThan(365 * 24 * 60 * 60 * 1000);
  });

  it('prerenders the documentation inside this build’s output directory', () => {
    expect(readFileSync(join(scratch, 'module-url'), 'utf8')).toContain(
      pathToFileURL(outDir).href + '/',
    );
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

  it('uses the agent client terminology throughout the agent index and Markdown pages', () => {
    const pages = readdirSync(outDir, { recursive: true, encoding: 'utf8' }).filter((file) =>
      file.endsWith('.md'),
    );
    for (const path of ['llms.txt', ...pages]) {
      expect(readOutput(path), path).not.toMatch(/\bSI\b|super intelligence|\bAI clients?\b/u);
    }
    expect(readOutput('guides/glossary.md')).toMatch(/^## Agent client$/mu);
  });

  it('lists the agent client guide and preserves earlier client and connection bookmarks', () => {
    expect(readOutput('llms.txt')).toContain(
      '[Connect an agent client](https://docs.stendar.com/guides/mcp.md)',
    );
    expect(readOutput('guides/mcp.md')).toMatch(/^# Connect an agent client$/mu);
    const guide = readOutput('guides/mcp/index.html');
    expect(guide).toContain('id="choose-an-agent-client"');
    expect(guide).toContain('id="ask-a-human-to-connect-an-exchange-account"');
    expect(guide).toContain('id="ask-a-human-to-connect-coinbase"');
    for (const page of ['guides/agent-computer', 'guides/headless-server']) {
      const html = readOutput(`${page}/index.html`);
      expect(html).toContain('id="start-with-the-exchange-key"');
      expect(html).toContain('id="start-with-the-coinbase-key"');
    }
    for (const [page, fragment] of [
      ['getting-started', '6-set-up-an-ai-client'],
      ['getting-started/how-it-works', 'the-ai-client-and-its-agent-credential'],
      ['guides/cli', 'connect-an-ai-client'],
      ['guides/cli', 'when-an-ai-client-started-the-command'],
      ['guides/faq', 'which-exchanges-and-ai-clients-work'],
      ['guides/glossary', 'ai-client'],
      ['guides/mcp', 'choose-an-ai-client'],
      ['guides/troubleshooting', 'the-ai-client-does-not-list-the-stendar-tools'],
    ] as const) {
      const html = readOutput(`${page}/index.html`);
      expect(html).toContain(`id="${fragment}"`);
      expect(html).toContain(`id="${fragment.replace(/\bai\b/u, 'si')}"`);
      const current = fragment.replace(
        /\bai-client/u,
        page === 'getting-started/how-it-works' ? 'client' : 'agent-client',
      );
      expect(html).toContain(`id="${current}"`);
    }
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

  it('gives code examples keyboard focus and distinct region names on each page', () => {
    const pages = readdirSync(outDir, { recursive: true, encoding: 'utf8' }).filter((path) =>
      path.endsWith('.html'),
    );
    let multipleExamples = false;
    for (const path of pages) {
      const blocks = readOutput(path).match(/<pre\b[^>]*>/gu) ?? [];
      if (blocks.length > 1) multipleExamples = true;
      const names = blocks.map((block) => {
        expect(block, path).toContain('tabindex="0"');
        expect(block, path).toContain('role="region"');
        const name = block.match(/aria-label="([^"]+)"/u)?.[1];
        expect(name, path).toMatch(/code example/iu);
        return name;
      });
      expect(new Set(names).size, path).toBe(blocks.length);
    }
    expect(multipleExamples).toBe(true);
  });

  it('names the search button from its visible label and platform shortcut', () => {
    const button = readOutput('index.html').match(
      /<button\b[^>]*data-open-modal[^>]*>[\s\S]*?<\/button>/u,
    )?.[0];
    expect(button).toBeDefined();
    const ids = button?.match(/aria-labelledby="([^"]+)"/u)?.[1]?.split(' ');
    expect(ids).toHaveLength(2);
    expect(button).toMatch(new RegExp(`<span[^>]*id="${ids?.[0]}"[^>]*>Search</span>`, 'u'));
    expect(button).toMatch(new RegExp(`<kbd[^>]*id="${ids?.[1]}"`, 'u'));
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

  it('resolves links to published guides and their sections after rendering', () => {
    const pages = new Map<string, Set<string>>();
    const links: { from: URL; to: URL }[] = [];
    for (const [, location] of readOutput('sitemap-0.xml').matchAll(/<loc>([^<]+)<\/loc>/gu)) {
      if (!location) continue;
      const from = new URL(location);
      const html = readOutput(`${from.pathname}index.html`);
      const ids = [...html.matchAll(/\sid="([^"]+)"/gu)].flatMap((match) => match[1] ?? []);
      pages.set(from.pathname, new Set(ids));
      for (const [, href] of html.matchAll(/<a\s[^>]*?\bhref="([^"]+)"/gu)) {
        if (!href) continue;
        const to = new URL(href, from);
        if (to.origin === from.origin && to.pathname.endsWith('/')) links.push({ from, to });
      }
    }
    expect(links.length).toBeGreaterThan(0);
    for (const { from, to } of links) {
      const label = `${from.pathname} links to ${to.pathname}${to.hash}`;
      const ids = pages.get(to.pathname);
      expect(ids, label).toBeDefined();
      if (to.hash) expect(ids, label).toContain(decodeURIComponent(to.hash.slice(1)));
    }
    const tools = pages.get('/guides/mcp/');
    for (const id of ['agent-tools', 'use-the-eight-tools', 'use-the-nine-tools']) {
      expect(tools).toContain(id);
    }
  });

  it('keeps copyable install instructions independent of a particular build', () => {
    const instructions = readOutput('getting-started.md');
    expect(instructions).toContain('https://github.com/StendarCorp/Stendar/releases');
    expect(instructions).not.toMatch(/releases\/download\/|\bversion=['"]?\d+\.\d+\.\d+/u);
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

  it.each([publicSite, {}])(
    'denies access to sensors in production and previews with %j',
    async (env) => {
      const response = await onRequest({ env, request: request('/'), next: page });
      expect(response.headers.get('permissions-policy')).toBe(
        'camera=(), microphone=(), geolocation=()',
      );
    },
  );

  it.each(['GET', 'HEAD'])(
    'declares the charset on %s requests for security.txt',
    async (method) => {
      const response = await onRequest({
        env: publicSite,
        request: new Request('https://docs.stendar.com/.well-known/security.txt', { method }),
        next: async () => new Response(null, { headers: { 'content-type': 'text/plain' } }),
      });
      expect(response.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    },
  );

  it('serves Markdown mirrors as UTF-8 text when the asset store reports binary data', async () => {
    const response = await onRequest({
      env: publicSite,
      request: request('/guides/mcp.md'),
      next: async () =>
        new Response('# Connect an agent client', {
          headers: { 'content-type': 'application/octet-stream' },
        }),
    });
    expect(response.headers.get('content-type')).toBe('text/markdown; charset=utf-8');
    expect(await response.text()).toBe('# Connect an agent client');
  });

  it('preserves revalidation and identifies cached Markdown without a response body', async () => {
    const response = await onRequest({
      env: publicSite,
      request: request('/getting-started.md?from=index'),
      next: async () => new Response(null, { status: 304, headers: { etag: '"unchanged"' } }),
    });
    expect(response.status).toBe(304);
    expect(response.headers.get('etag')).toBe('"unchanged"');
    expect(response.headers.get('content-type')).toBe('text/markdown; charset=utf-8');
    expect(response.body).toBeNull();
  });

  it('preserves the HTML error page for a missing Markdown mirror', async () => {
    const response = await onRequest({
      env: publicSite,
      request: request('/missing.md'),
      next: async () =>
        new Response(null, { status: 404, headers: { 'content-type': 'text/html' } }),
    });
    expect(response.status).toBe(404);
    expect(response.headers.get('content-type')).toBe('text/html');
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
