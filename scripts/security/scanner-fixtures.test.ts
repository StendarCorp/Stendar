import { describe, expect, it } from 'vitest';

import { findScannerCaseProblems, gitleaksCases, iocCases } from './check-scanner-fixtures.ts';
import { resolveGitleaksBinary } from './pinned-gitleaks.ts';

const scannerCase = (finds: string | null, reported: readonly string[]) => ({
  name: 'The fixture "sample"',
  finds,
  fix: 'Fix the rule',
  scan: () => reported,
});

describe('scanner fixture check', () => {
  it('reports a known false positive that the scanner flags again', () => {
    expect(findScannerCaseProblems([scannerCase(null, ['credential-exfil-shape'])])).toEqual([
      'The fixture "sample" is a known false positive, but the scanner reported credential-exfil-shape. Fix the rule',
    ]);
  });

  it('reports a known true positive that the scanner stops finding', () => {
    expect(
      findScannerCaseProblems([scannerCase('generic-api-key', ['stendar-credential-secret'])]),
    ).toEqual([
      'The fixture "sample" is a known true positive, but the scanner did not report generic-api-key. Fix the rule',
    ]);
  });

  it('holds every indicator-of-compromise and gitleaks fixture with the current rules', () => {
    expect(
      findScannerCaseProblems([...iocCases, ...gitleaksCases(resolveGitleaksBinary())]),
    ).toEqual([]);
  });
});
