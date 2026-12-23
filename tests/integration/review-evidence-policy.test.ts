import { describe, expect, it } from 'vitest';
import { lintWorkspaceFixture } from '../workspace-fixture.js';

function lintFixture(source: string) {
  return lintWorkspaceFixture({
    parent: 'scripts/ci',
    files: { 'second-reader.ts': `${source}\n` },
  });
}

const fields = "import { fieldOf } from '../unknown-fields.ts';\n";

describe('integration: each fact the review check rests on has one reader', () => {
  it.each([
    [
      'its own read of a run list',
      'one-listing-reader',
      `${fields}export const runs = (listing: unknown) => fieldOf(listing, 'workflow_runs');`,
    ],
    [
      'its own read of a job list through a named key',
      'one-listing-reader',
      `${fields}const key = 'jobs';\nexport const jobs = (listing: unknown) => fieldOf(listing, key);`,
    ],
    [
      'its own read of a typed run list',
      'one-listing-reader',
      'export const runs = (listing: { readonly workflow_runs: readonly unknown[] }) =>\n  listing.workflow_runs;',
    ],
    [
      'its own request for the decision history',
      'one-decision-reader',
      'export const history = (repo: string) =>\n  `repos/${repo}/actions/workflows/review-coverage.yml/runs?per_page=1`;',
    ],
    [
      'a joined request for the decision history',
      'one-decision-reader',
      "export const history = ['repos/org/app', 'actions/workflows/review-coverage.yml/runs'].join('/');",
    ],
    [
      'its own check of the money mark',
      'one-money-lookup',
      "import type { Module } from '../modules.ts';\nexport const money = (module: Module) => module.moneyPath === true;",
    ],
    [
      'a money check through the reader that skips documents',
      'one-money-lookup',
      "import { reviewedModuleTouches } from '../money-path.ts';\nexport const touches = reviewedModuleTouches;",
    ],
  ])('rejects %s', (_name, rule, source) => {
    const result = lintFixture(source);
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain(`review-evidence-policy(${rule})`);
  });

  it('accepts a caller that asks the owners', () => {
    const result = lintFixture(
      "import { markedOwner } from '../main-refresh.ts';\nimport type { Module } from '../modules.ts';\nimport { observedRecord } from '../review-record.ts';\nimport { completeRows } from '../review-run.ts';\nexport const jobs = (listing: unknown) => completeRows(listing, 'jobs', 'The job list');\nexport const decision = (repo: string) => observedRecord(repo, 7);\nexport const money = (modules: readonly Module[]) =>\n  markedOwner(modules, ['moneyPath'], 'docs/guide.md');",
    );
    expect(result.status, result.output).toBe(0);
  });
});
