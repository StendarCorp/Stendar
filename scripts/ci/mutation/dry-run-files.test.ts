import { describe, expect, it } from 'vitest';
import { filesMissingFromDryRun } from './dry-run-files.ts';

const report = JSON.stringify({
  files: {},
  testFiles: {
    'tests/ran.test.ts': { tests: [{ id: '1', name: 'ran' }] },
    'tests/emptied.test.ts': { tests: [] },
  },
});

describe('the check that a mutation dry run reached every test file of its slice', () => {
  it('names each slice test file the dry run reported no test from, matching report paths from the root the run used', () => {
    expect(
      filesMissingFromDryRun({
        sliceFiles: [
          '/repository/tests/ran.test.ts',
          '/repository/tests/emptied.test.ts',
          '/repository/tests/dropped.test.ts',
        ],
        report,
        reportRoot: '/repository',
      }),
    ).toEqual(['/repository/tests/emptied.test.ts', '/repository/tests/dropped.test.ts']);
  });

  it('names no file when the dry run reported a test from each one', () => {
    expect(
      filesMissingFromDryRun({
        sliceFiles: ['/repository/tests/ran.test.ts'],
        report,
        reportRoot: '/repository',
      }),
    ).toEqual([]);
  });
});
