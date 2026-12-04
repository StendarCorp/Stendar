import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const docsPagesPath = 'docs/src/content/docs';

const docsPagesDirectory = fileURLToPath(new URL(`../../${docsPagesPath}/`, import.meta.url));

export interface DocsPage {
  readonly page: string;
  readonly file: string;
  readonly text: string;
}

export const readDocsPage = (page: string): string =>
  readFileSync(join(docsPagesDirectory, page), 'utf8');

export const docsPages = (): DocsPage[] =>
  readdirSync(docsPagesDirectory, { recursive: true, encoding: 'utf8' })
    .filter((entry) => entry.endsWith('.md'))
    .map((entry) => entry.replaceAll('\\', '/'))
    .map((page) => ({ page, file: `${docsPagesPath}/${page}`, text: readDocsPage(page) }));
