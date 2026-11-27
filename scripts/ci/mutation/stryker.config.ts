const reportDirectory = process.env.STENDAR_MUTATION_REPORT_DIR ?? 'reports/mutation';

export default {
  testRunner: 'vitest',
  plugins: ['@stryker-mutator/vitest-runner'],
  vitest: {
    configFile: 'scripts/ci/mutation/vitest.config.ts',
    related: false,
  },
  mutate: [
    'control/src/authority/policy/index.ts',
    'control/src/authority/reservations/index.ts',
    'control/src/authority/reservations/assembly.ts',
    'control/src/authority/capability-controls/index.ts',
  ],
  ignorePatterns: ['/archive', '/docs', '/reports', '/.turbo', '/.claude/skills'],
  coverageAnalysis: 'perTest',
  ignoreStatic: true,
  concurrency: 2,
  timeoutMS: 30000,
  reporters: ['clear-text', 'progress', 'json', 'html'],
  jsonReporter: { fileName: `${reportDirectory}/mutation.json` },
  htmlReporter: { fileName: `${reportDirectory}/mutation.html` },
  clearTextReporter: { allowColor: false, logTests: false },
  thresholds: { high: 80, low: 60, break: null },
  tempDirName: '.stryker-tmp',
  cleanTempDir: 'always',
};
