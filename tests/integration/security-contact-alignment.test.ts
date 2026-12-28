import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { isMapping, parseYaml } from '../../scripts/security/yaml-config.ts';
import { matching } from '../matchers.js';
import { docsPages, readDocsPage } from './docs-pages.ts';

const REPO_ROOT = resolve(process.cwd());
const PRIVATE_REPORT_URL = 'https://github.com/StendarCorp/Stendar/security/advisories/new';
const SECURITY_EMAIL = 'security@stendar.com';
const SUPPORT_EMAIL = 'support@stendar.com';
const QUESTIONS_URL = 'https://github.com/StendarCorp/Stendar/discussions/categories/q-a';

function readRepoFile(relativePath: string): string {
  return readFileSync(resolve(REPO_ROOT, relativePath), 'utf8');
}

function chooserLink(name: string): unknown {
  const file = '.github/ISSUE_TEMPLATE/config.yml';
  const { value } = parseYaml(file, readRepoFile(file));
  if (!isMapping(value)) return undefined;
  const links = value['contact_links'];
  return Array.isArray(links)
    ? links.find((link: unknown) => isMapping(link) && link['name'] === name)
    : undefined;
}

describe('integration: contact alignment', () => {
  it('routes vulnerability reports to GitHub private reporting with the security email as the fallback, in the repository and the docs', () => {
    const securityPolicy = readRepoFile('SECURITY.md');
    const readme = readRepoFile('README.md');

    expect(securityPolicy).toContain(PRIVATE_REPORT_URL);
    expect(securityPolicy).toContain(`email ${SECURITY_EMAIL}`);
    expect(securityPolicy).toContain('first reply within 3 business days');
    expect(readme).toContain(
      `[private vulnerability report](${PRIVATE_REPORT_URL}) or email [${SECURITY_EMAIL}](mailto:${SECURITY_EMAIL})`,
    );
    expect(readRepoFile('.github/ISSUE_TEMPLATE/config.yml')).toContain(
      'blank_issues_enabled: false',
    );
    const reporting = readDocsPage('guides/security.md').split('## Report a vulnerability')[1];
    expect(reporting).toContain(`[private vulnerability report on GitHub](${PRIVATE_REPORT_URL})`);
    expect(reporting).toContain(
      `If you cannot use the form, email [${SECURITY_EMAIL}](mailto:${SECURITY_EMAIL})`,
    );
    expect(chooserLink('Report a security vulnerability')).toEqual({
      name: 'Report a security vulnerability',
      url: PRIVATE_REPORT_URL,
      about: matching.stringContaining(SECURITY_EMAIL),
    });
  });

  it('routes questions to Discussions Q&A from the README, CONTRIBUTING, the issue chooser and the docs', () => {
    expect(readRepoFile('README.md')).toContain(
      `[GitHub Discussions Q&A](${QUESTIONS_URL}) or email [${SUPPORT_EMAIL}](mailto:${SUPPORT_EMAIL})`,
    );
    expect(readRepoFile('CONTRIBUTING.md')).toContain(QUESTIONS_URL);
    expect(readRepoFile('CONTRIBUTING.md')).toContain(`by email to ${SUPPORT_EMAIL}`);
    expect(readDocsPage('guides/troubleshooting.md')).toContain(
      `Ask in [GitHub Discussions Q&A](${QUESTIONS_URL}) or email [${SUPPORT_EMAIL}](mailto:${SUPPORT_EMAIL})`,
    );
    expect(chooserLink('Ask a question')).toEqual({
      name: 'Ask a question',
      url: QUESTIONS_URL,
      about: matching.stringContaining(SUPPORT_EMAIL),
    });
  });

  it('gives no other Discussions link, vulnerability report link or Stendar email address on any docs page', () => {
    const pages = docsPages();
    expect(pages.length).toBeGreaterThan(1);
    for (const { file, text } of pages) {
      for (const [link] of text.matchAll(
        /https:\/\/github\.com\/StendarCorp\/Stendar\/(?:discussions|security)[^\s)"'>]*/giu,
      )) {
        expect([QUESTIONS_URL, PRIVATE_REPORT_URL], `${file} links ${link}`).toContain(link);
      }
      for (const [address] of text.matchAll(/[\w.+-]+@stendar\.com/giu)) {
        expect([SECURITY_EMAIL, SUPPORT_EMAIL], `${file} names ${address}`).toContain(address);
      }
    }
  });
});
