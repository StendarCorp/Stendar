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
  site: 'https://stendar-docs.pages.dev',
  vite: { build: { license: { fileName: viteLicenseFile } } },
  integrations: [
    starlight({
      title: 'Stendar',
      description:
        'A local control plane for AI agents that trade: your exchange key, your policy and limits, your decisions, and your audit log stay on your machine.',
      social: [],
      sidebar: [
        { label: 'Overview', link: '/' },
        { label: 'Getting started', items: [{ autogenerate: { directory: 'getting-started' } }] },
        { label: 'Concepts', items: [{ autogenerate: { directory: 'concepts' } }] },
        { label: 'Guides', items: [{ autogenerate: { directory: 'guides' } }] },
      ],
    }),
    siteNotices,
  ],
});
