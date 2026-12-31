import { fileURLToPath } from 'node:url';

import type { AstroIntegration } from 'astro';
import { defineConfig } from 'astro/config';
import starlight from '@astrojs/starlight';

import { viteLicenseFile, writeSiteNotices } from '../scripts/open-source/site-notices.ts';
import { docsTopics } from './src/lib/navigation.ts';
import { siteDescription } from './src/lib/site.ts';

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

const repository = 'https://github.com/StendarCorp/Stendar';
const website = 'https://stendar.com';
const address = {
  site: 'https://docs.stendar.com',
};
const socialCard = new URL('/social-card.png', address.site).href;

export default defineConfig({
  ...address,
  redirects: { '/concepts/principles': '/guides/security/' },
  vite: {
    build: {
      assetsInlineLimit: (file) => (file.endsWith('.js') ? false : undefined),
      license: { fileName: viteLicenseFile },
    },
    environments: { prerender: { resolve: { noExternal: ['cookie'] } } },
  },
  integrations: [
    starlight({
      title: 'Stendar Docs',
      routeMiddleware: './src/starlight-discovery.ts',
      components: { PageFrame: './src/components/PageFrame.astro' },
      customCss: ['./src/styles/docs.css'],
      favicon: '/favicon.png',
      description: siteDescription,
      head: [
        {
          tag: 'meta',
          attrs: { name: 'msvalidate.01', content: '682A41BE097BE157C646F4E80D2A9D7C' },
        },
        { tag: 'meta', attrs: { property: 'og:image', content: socialCard } },
        { tag: 'meta', attrs: { property: 'og:image:width', content: '1200' } },
        { tag: 'meta', attrs: { property: 'og:image:height', content: '630' } },
        { tag: 'meta', attrs: { property: 'og:image:alt', content: 'Stendar Docs' } },
        { tag: 'meta', attrs: { name: 'twitter:image', content: socialCard } },
      ],
      social: [
        { icon: 'github', label: 'GitHub', href: repository },
        { icon: 'external', label: 'Stendar website', href: website },
      ],
      editLink: { baseUrl: `${repository}/edit/main/docs/` },
      lastUpdated: true,
      sidebar: [
        { label: 'Overview', link: '/' },
        ...docsTopics.map(({ sidebarLabel, collapsed, pages }) => ({
          label: sidebarLabel,
          collapsed,
          items: [...pages],
        })),
        {
          label: 'External project links',
          collapsed: true,
          items: [
            { label: 'Stendar website', link: website },
            { label: 'GitHub', link: repository },
            { label: 'Releases', link: `${repository}/releases` },
            { label: 'Discussions', link: `${repository}/discussions` },
            { label: 'Changelog', link: `${website}/changelog/` },
            { label: 'Terms', link: `${website}/legal/terms/` },
            { label: 'Privacy policy', link: `${website}/legal/privacy-policy/` },
            { label: 'Risk disclosure', link: `${website}/legal/risk/` },
            { label: 'Report a vulnerability', link: `${website}/legal/security/` },
          ],
        },
      ],
    }),
    siteNotices,
  ],
});
