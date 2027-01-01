import { mutatePattern, selectedMutationSlice } from './slices.ts';

const { name, slice } = selectedMutationSlice();
export const reportDirectory =
  process.env.STENDAR_MUTATION_REPORT_DIR ?? `reports/mutation/${name}`;

export default {
  testRunner: 'vitest',
  plugins: ['@stryker-mutator/vitest-runner'],
  vitest: {
    configFile: 'scripts/ci/mutation/vitest.config.ts',
    pool: 'forks',
    related: false,
  },
  mutate: slice.mutate.map(mutatePattern),
  ignorePatterns: ['/archive', '/docs', '/reports', '/.turbo', '/.claude/skills'],
  coverageAnalysis: 'perTest',
  ignoreStatic: true,
  concurrency: 2,
  timeoutMS: 30000,
  dryRunTimeoutMinutes: slice.dryRunMinutes,
  reporters: ['clear-text', 'progress', 'json', 'html'],
  jsonReporter: { fileName: `${reportDirectory}/mutation.json` },
  htmlReporter: { fileName: `${reportDirectory}/mutation.html` },
  clearTextReporter: { allowColor: false, logTests: false },
  thresholds: { high: 80, low: 60, break: null },
  tempDirName: '.stryker-tmp',
  cleanTempDir: 'always',
};
