import { fileURLToPath } from 'node:url';

import type { AstroIntegration } from 'astro';
import { defineConfig } from 'astro/config';
import starlight from '@astrojs/starlight';

import { viteLicenseFile, writeSiteNotices } from '../scripts/open-source/site-notices.ts';

const siteNotices: AstroIntegration = {
  name: 'stendar-site-notices',
  hooks: {
    'astro:build:done': ({ dir }) =>
      writeSiteNotices({
        repositoryRoot: fileURLToPath(new URL('../', import.meta.url)),
        siteRoot: fileURLToPath(new URL('./', import.meta.url)),
        outputDirectory: fileURLToPath(dir),
        siteName: 'the Stendar documentation site',
      }),
  },
};

export default defineConfig({
  site: 'https://docs.stendar.com',
  redirects: { '/concepts/principles': '/guides/security/' },
  vite: { build: { license: { fileName: viteLicenseFile } } },
  integrations: [
    starlight({
      title: 'Stendar Docs',
      components: { SiteTitle: './src/components/SiteTitle.astro' },
      routeMiddleware: './src/starlight-discovery.ts',
      customCss: ['./src/styles/docs.css'],
      favicon: '/stendar-logo.png',
      description:
        'A local control plane for AI agents that trade: your exchange key, your policy and limits, your decisions, and your audit log stay on your machine.',
      social: [],
      sidebar: [
        { label: 'Overview', link: '/' },
        {
          label: 'Getting started',
          items: [
            'getting-started',
            'getting-started/installation',
            { slug: 'guides/mcp', label: 'Connect an AI client' },
          ],
        },
        {
          label: 'Trading and approvals',
          items: [
            'guides/coinbase',
            'guides/live-controls',
            'guides/financial-controls',
            'guides/paired-phones',
            'guides/telegram-decisions',
          ],
        },
        {
          label: 'Deployment',
          collapsed: true,
          items: ['guides/remote-agents', 'guides/headless-server', 'guides/agent-computer'],
        },
        {
          label: 'Reference and support',
          items: [
            { slug: 'guides/cli', label: 'CLI commands' },
            'guides/connections',
            'guides/security',
            'guides/troubleshooting',
          ],
        },
      ],
    }),
    siteNotices,
  ],
});
