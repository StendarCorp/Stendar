import { pagePalette } from './style.js';

const DIRECTIVE_SEPARATOR = '; ';

export const metaContentSecurityPolicy = (relayPolicy: string): string =>
  relayPolicy
    .split(DIRECTIVE_SEPARATOR)
    .filter((directive) => !directive.startsWith('frame-ancestors '))
    .join(DIRECTIVE_SEPARATOR);

export const PAGE_FILES = {
  document: 'index.html',
  script: 'page.js',
  serviceWorker: 'service-worker.js',
  style: 'page.css',
  manifest: 'manifest.webmanifest',
  licences: 'licenses.txt',
} as const;

export const pageDocument = (relayPolicy: string): string =>
  [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="${metaContentSecurityPolicy(relayPolicy)}">`,
    '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">',
    '<meta name="color-scheme" content="light dark">',
    `<meta name="theme-color" content="${pagePalette.light.paper}">`,
    '<title>Stendar</title>',
    `<link rel="manifest" href="${PAGE_FILES.manifest}">`,
    `<link rel="stylesheet" href="${PAGE_FILES.style}">`,
    `<script type="module" src="${PAGE_FILES.script}"></script>`,
    '</head>',
    '<body></body>',
    '</html>',
    '',
  ].join('\n');

export const pageManifest = (): string =>
  `${JSON.stringify(
    {
      name: 'Stendar',
      short_name: 'Stendar',
      description: 'See the proposals that wait for your decision in Stendar.',
      display: 'standalone',
      scope: './',
      background_color: pagePalette.light.paper,
      theme_color: pagePalette.light.paper,
    },
    null,
    2,
  )}\n`;
