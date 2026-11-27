import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { load } from 'js-yaml';
import { afterEach, describe, expect, it } from 'vitest';

import {
  CLASSIFICATIONS_PATH,
  collectReadinessIssues,
  findConflictingSurfaces,
  findUnclassifiedSurfaces,
  classificationsForSurface,
  parseClassifications,
  parseWorkspaceGlobs,
  patternToRegExp,
  topLevelTrackedFiles,
} from './check-readiness-classifications.ts';
import { matching } from '../../tests/matchers.js';

const CHECKER_CLI_PATH = fileURLToPath(
  new URL('./check-readiness-classifications.ts', import.meta.url),
);
const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const CI_WORKFLOW = fileURLToPath(new URL('../../.github/workflows/ci.yml', import.meta.url));
const ROOT_PACKAGE_JSON = fileURLToPath(new URL('../../package.json', import.meta.url));
const READINESS_STEP_NAME = 'Check open-source readiness classifications';

interface WorkflowStep {
  name?: string;
  run?: string;
}

function ciJobSteps(jobName: string): WorkflowStep[] {
  const workflow = load(readFileSync(CI_WORKFLOW, 'utf8')) as {
    jobs: Record<string, { steps: WorkflowStep[] }>;
  };
  return workflow.jobs[jobName]!.steps;
}

function secretScanReadinessCommand(): string {
  const step = ciJobSteps('secret-scan').find(
    (candidate) => candidate.name === READINESS_STEP_NAME,
  );
  expect(step?.run, `secret-scan must run the "${READINESS_STEP_NAME}" step`).toBeTruthy();
  return step!.run!;
}

const FIXTURE_ROWS = [
  { path: 'scripts/open-source', classification: 'private', reason: 'Readiness checker.' },
  { path: 'pnpm-workspace.yaml', classification: 'public', reason: 'Workspace list.' },
];

function writeFixtureClassifications(root: string, rows: unknown[]): void {
  writeFileSync(join(root, CLASSIFICATIONS_PATH), JSON.stringify(rows));
}

const fixtureRepositories: string[] = [];

afterEach(() => {
  for (const repository of fixtureRepositories.splice(0)) {
    rmSync(repository, { recursive: true, force: true });
  }
});

function createFixtureRepository(): string {
  const root = mkdtempSync(join(tmpdir(), 'stendar-readiness-step-'));
  fixtureRepositories.push(root);
  mkdirSync(join(root, 'scripts/open-source'), { recursive: true });
  copyFileSync(
    CHECKER_CLI_PATH,
    join(root, 'scripts/open-source/check-readiness-classifications.ts'),
  );
  mkdirSync(join(root, 'features/new-surface'), { recursive: true });
  writeFileSync(join(root, 'features/new-surface/README.md'), 'New surface.\n');
  writeFileSync(join(root, 'pnpm-workspace.yaml'), "packages:\n  - 'packages/*'\n");
  writeFixtureClassifications(root, FIXTURE_ROWS);
  execFileSync('git', ['init', '--quiet'], { cwd: root });
  execFileSync('git', ['add', '.'], { cwd: root });
  return root;
}

function runSecretScanStep(root: string) {
  return spawnSync('bash', ['-c', secretScanReadinessCommand()], { cwd: root, encoding: 'utf8' });
}

function row(path: string, classification = 'public', reason = 'Reason.') {
  return { path, classification, reason };
}

function errorsFor(rows: unknown): string[] {
  return parseClassifications(JSON.stringify(rows)).errors;
}

describe('open-source readiness classification rows', () => {
  it('accepts rows with a path, a public or private classification, and a reason', () => {
    expect(errorsFor([row('sdk/core'), row('archive', 'private')])).toEqual([]);
  });

  it('strips a trailing slash from a row path', () => {
    expect(parseClassifications(JSON.stringify([row('docs/')])).entries).toEqual([
      { path: 'docs', classification: 'public' },
    ]);
  });

  it('rejects a classification other than public or private', () => {
    expect(errorsFor([row('legal', 'public-candidate')])).toEqual([
      'Invalid classification "public-candidate" for legal',
    ]);
  });

  it('rejects a row without a reason', () => {
    expect(errorsFor([row('archive', 'private', ' ')])).toEqual([
      'Classification row for archive has no reason',
    ]);
  });

  it('rejects a second row for the same path', () => {
    expect(errorsFor([row('sdk/core'), row('sdk/core')])).toEqual([
      'Duplicate classification row for sdk/core',
    ]);
  });

  it('rejects a row without a path', () => {
    expect(errorsFor([{ classification: 'public', reason: 'No path.' }])).toEqual([
      'Classification row 0 has no path',
    ]);
  });

  it('rejects a file that is not an array of rows', () => {
    expect(errorsFor({ rows: [] })).toEqual([
      `${CLASSIFICATIONS_PATH} must be a JSON array of rows.`,
    ]);
  });

  it('names the file when it is not valid JSON', () => {
    expect(parseClassifications('[{').errors[0]).toContain(
      `${CLASSIFICATIONS_PATH} is not valid JSON`,
    );
  });
});

describe('open-source readiness surface matching', () => {
  const entries = [
    { path: 'sdk/core', classification: 'public' },
    { path: 'sdk/provider-*', classification: 'public' },
    { path: 'tools/notes', classification: 'private' },
  ];

  it('classifies a surface named by a row', () => {
    expect(findUnclassifiedSurfaces(['sdk/core'], entries)).toEqual([]);
  });

  it('classifies a surface matched by a glob row', () => {
    expect(findUnclassifiedSurfaces(['sdk/provider-aave'], entries)).toEqual([]);
  });

  it('treats a directory as classified when a row covers one of its children', () => {
    expect(findUnclassifiedSurfaces(['sdk', 'tools'], entries)).toEqual([]);
  });

  it('reports a new workspace package that no row names', () => {
    expect(findUnclassifiedSurfaces(['sdk/brand-new-package'], entries)).toEqual([
      'sdk/brand-new-package',
    ]);
  });

  it('anchors glob rows at both ends', () => {
    expect(patternToRegExp('sdk/provider-*').test('internal/sdk/provider-coinbase')).toBe(false);
  });

  it('reports a surface that rows classify both public and private', () => {
    const overlapping = [
      { path: 'sdk/core', classification: 'public' },
      { path: 'sdk/*', classification: 'private' },
    ];
    expect(findConflictingSurfaces(['sdk/core', 'sdk/other'], overlapping)).toEqual([
      { surface: 'sdk/core', classifications: ['private', 'public'] },
    ]);
  });

  it('allows overlapping rows that agree', () => {
    const overlapping = [
      { path: 'sdk/core', classification: 'public' },
      { path: 'sdk/*', classification: 'public' },
    ];
    expect(classificationsForSurface('sdk/core', overlapping)).toEqual(['public']);
  });

  it('lists tracked files at the repository root as surfaces', () => {
    expect(topLevelTrackedFiles(['README.md', 'sdk/core/package.json', '.nvmrc'])).toEqual([
      '.nvmrc',
      'README.md',
    ]);
  });

  it('parses the workspace package globs from pnpm-workspace.yaml text', () => {
    const globs = parseWorkspaceGlobs(
      [
        'packages:',
        "  - 'sdk/*'",
        "  - 'internal/tests'",
        "  - 'docs'",
        '',
        'catalog:',
        '  zod: ^4',
      ].join('\n'),
    );
    expect(globs).toEqual(['sdk/*', 'internal/tests', 'docs']);
  });
});

describe('open-source readiness repository state', () => {
  it('classifies every current workspace package, top-level file and directory, and workflow', () => {
    const result = collectReadinessIssues(REPO_ROOT);
    expect(result.issues).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.surfaceCount).toBeGreaterThan(0);
  });

  it('exits 0 when invoked directly against the real repo', () => {
    const result = spawnSync(process.execPath, [CHECKER_CLI_PATH], { encoding: 'utf8' });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('open-source readiness:');
  });
});

describe('open-source readiness secret-scan step', () => {
  it('fails the PR secret-scan step on an unclassified tracked top-level directory and passes once it is classified', () => {
    const root = createFixtureRepository();

    const unclassified = runSecretScanStep(root);
    expect(unclassified.status).not.toBe(0);
    expect(unclassified.stderr).toContain('Unclassified repo surface: features');

    writeFixtureClassifications(root, [
      ...FIXTURE_ROWS,
      { path: 'features/*', classification: 'public', reason: 'Product features.' },
    ]);
    execFileSync('git', ['add', '.'], { cwd: root });

    const classified = runSecretScanStep(root);
    expect(classified.stderr).toBe('');
    expect(classified.status).toBe(0);
    expect(classified.stdout).toContain('open-source readiness:');
  });
});

describe('open-source readiness wiring', () => {
  it('wires the gate into the root scripts, the required PR secret-scan job, nightly static analysis, and the security test suite', () => {
    const packageJson = JSON.parse(readFileSync(ROOT_PACKAGE_JSON, 'utf8')) as {
      scripts?: Record<string, string>;
    };

    expect(packageJson.scripts?.['check:open-source-readiness']).toContain(
      'scripts/open-source/check-readiness-classifications.ts',
    );
    expect(packageJson.scripts?.['test:security']).toContain('scripts/open-source/*.test.ts');
    expect(ciJobSteps('secret-scan').map((step) => step.run)).toContain(
      'node scripts/open-source/check-readiness-classifications.ts',
    );
    expect(ciJobSteps('static-analysis').map((step) => step.run)).toContainEqual(
      matching.stringContaining('node scripts/open-source/check-readiness-classifications.ts'),
    );
  });
});
