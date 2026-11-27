import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(process.cwd());
const CANONICAL_SECURITY_EMAIL = 'support@stendar.com';

function readRepoFile(relativePath: string): string {
  return readFileSync(resolve(REPO_ROOT, relativePath), 'utf8');
}

describe('integration: security contact alignment', () => {
  it('routes GitHub issue security contact_links to the documented disclosure email', () => {
    const issueTemplateConfig = readRepoFile('.github/ISSUE_TEMPLATE/config.yml');
    const securityPolicy = readRepoFile('SECURITY.md');
    const readme = readRepoFile('README.md');

    expect(securityPolicy).toContain(`email ${CANONICAL_SECURITY_EMAIL}`);
    expect(readme).toContain(CANONICAL_SECURITY_EMAIL);

    expect(issueTemplateConfig).toContain('blank_issues_enabled: false');
    expect(issueTemplateConfig).toContain('name: Report a security vulnerability');
    expect(issueTemplateConfig).toContain(`url: mailto:${CANONICAL_SECURITY_EMAIL}`);
    expect(issueTemplateConfig.match(/mailto:[^\s'"]+/gu)).toEqual([
      `mailto:${CANONICAL_SECURITY_EMAIL}`,
    ]);
  });
});
