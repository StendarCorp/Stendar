import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';

import { inScratch } from './check-gitleaks-coverage.ts';
import { findScannerCaseProblems, gitleaksCases, iocCases } from './check-scanner-fixtures.ts';
import { resolveGitleaksBinary } from './pinned-gitleaks.ts';

const scannerCase = (finds: string | null, reported: readonly string[]) => ({
  name: 'The fixture "sample"',
  finds,
  fix: 'Fix the rule',
  scan: () => reported,
});

const checker = fileURLToPath(new URL('./check-scanner-fixtures.ts', import.meta.url));

const runFixtureChecker = (scanner: string, gitleaks: string) =>
  spawnSync(process.execPath, [checker, scanner], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, SCANNER_BINARY: gitleaks },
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

  it('reports an extra finding on a fixture with one expected finding', () => {
    expect(
      findScannerCaseProblems([
        scannerCase('generic-api-key', ['generic-api-key', 'stendar-credential-secret']),
      ]),
    ).toEqual([
      'The fixture "sample" expects only generic-api-key, but the scanner reported generic-api-key, stendar-credential-secret. Fix the rule',
    ]);
  });

  it('plants the same gitleaks fixture in separate processes', () => {
    const gitleaks = resolveGitleaksBinary();
    inScratch('stendar-scanner-repeatability-', ({ report }) => {
      const scanner = join(dirname(report), 'recording-scanner');
      writeFileSync(
        scanner,
        '#!/bin/sh\nset -eu\ncp "$2/tests/unlisted-synthetic-secret.test.ts" "$0.input"\nexec "$SCANNER_BINARY" "$@"\n',
        { mode: 0o700 },
      );
      const run = () => {
        const result = runFixtureChecker(scanner, gitleaks);
        return { input: readFileSync(`${scanner}.input`, 'utf8'), result };
      };
      const first = run();
      const second = run();
      expect(first.input === second.input, 'The planted fixture differed between processes').toBe(
        true,
      );
      expect(first.result.status, first.result.stderr).toBe(0);
      expect(second.result.status, second.result.stderr).toBe(0);
    });
  });

  it('keeps unrelated parent environment variables out of the scanner process', () => {
    const gitleaks = resolveGitleaksBinary();
    inScratch('stendar-scanner-environment-', ({ report }) => {
      const scanner = join(dirname(report), 'environment-checking-scanner');
      writeFileSync(
        scanner,
        `#!/bin/sh
if [ "\${STENDAR_SCANNER_FIXTURE_TEST_SENTINEL+x}" = x ]; then exit 1; fi
exec "$SCANNER_BINARY" "$@"
`,
        { mode: 0o700 },
      );
      vi.stubEnv('STENDAR_SCANNER_FIXTURE_TEST_SENTINEL', 'present');
      try {
        expect(runFixtureChecker(scanner, gitleaks).status).toBe(0);
      } finally {
        vi.unstubAllEnvs();
      }
    });
  });

  it('holds every indicator-of-compromise and gitleaks fixture with the current rules', () => {
    expect(
      findScannerCaseProblems([...iocCases, ...gitleaksCases(resolveGitleaksBinary())]),
    ).toEqual([]);
  });
});
