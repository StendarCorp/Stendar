import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(process.cwd());
const PRIVATE_REPORT_URL = 'https://github.com/StendarCorp/Stendar/security/advisories/new';
const FALLBACK_SECURITY_EMAIL = 'support@stendar.com';

function readRepoFile(relativePath: string): string {
  return readFileSync(resolve(REPO_ROOT, relativePath), 'utf8');
}

describe('integration: security contact alignment', () => {
  it('routes vulnerability reports to GitHub private reporting with the support email as the fallback', () => {
    const issueTemplateConfig = readRepoFile('.github/ISSUE_TEMPLATE/config.yml');
    const securityPolicy = readRepoFile('SECURITY.md');
    const readme = readRepoFile('README.md');

    expect(securityPolicy).toContain(PRIVATE_REPORT_URL);
    expect(securityPolicy).toContain(`email ${FALLBACK_SECURITY_EMAIL}`);
    expect(securityPolicy).toContain('first reply within 3 business days');
    expect(readme).toContain(FALLBACK_SECURITY_EMAIL);

    expect(issueTemplateConfig).toContain('blank_issues_enabled: false');
    expect(issueTemplateConfig).toContain('name: Report a security vulnerability');
    expect(issueTemplateConfig).toContain(`url: ${PRIVATE_REPORT_URL}`);
    expect(issueTemplateConfig).toContain(FALLBACK_SECURITY_EMAIL);
    expect(issueTemplateConfig).not.toMatch(/mailto:/u);
  });
});
