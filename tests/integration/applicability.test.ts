import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { describe, expect, it } from 'vitest';
import { withWorkspaceFixture } from '../workspace-fixture.js';
import { isolatedChildEnvironment } from '../isolated-home.js';

const REPO_ROOT = resolve(process.cwd());

function ciLaneFixtureEnv(lane: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...isolatedChildEnvironment(),
    CI: 'true',
    STENDAR_TEST_LANE: lane,
  };
  for (const name of ['PATH', 'TMPDIR'] as const) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  return env;
}

function runLaneFixture(input: { readonly lane: string; readonly condition: boolean }) {
  const source = `import { it, expect } from 'vitest';\nimport { requireLane } from '../applicability.js';\nit('observes the declared lane', (context) => { requireLane(context, { lane: 'macos-latest', condition: ${String(input.condition)}, reason: 'fixture condition is unmet' }); expect(JSON.parse('1')).toBe(1); });\n`;
  return withWorkspaceFixture(
    {
      parent: 'tests',
      files: { 'contract.test.ts': source, 'vitest.config.ts': 'export default {};\n' },
    },
    (directory) => {
      const result = spawnSync(
        'corepack',
        [
          'pnpm',
          'exec',
          'vitest',
          'run',
          '--root',
          directory,
          '--no-cache',
          '--reporter',
          'verbose',
        ],
        {
          cwd: REPO_ROOT,
          encoding: 'utf8',
          env: ciLaneFixtureEnv(input.lane),
        },
      );
      return { status: result.status, output: result.stdout + result.stderr };
    },
  );
}

describe('requireLane', () => {
  it('fails the test with its reason when the declared lane lacks the promised condition', () => {
    const result = runLaneFixture({ lane: 'macos-latest', condition: false });

    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain('fixture condition is unmet');
    expect(result.output).toContain('1 failed');
  });

  it('skips the test with its reason as the note outside the declared lane', () => {
    const result = runLaneFixture({ lane: 'ubuntu-latest', condition: false });

    expect(result.status, result.output).toBe(0);
    expect(stripVTControlCharacters(result.output)).toMatch(
      /observes the declared lane(?: \d+ms)? \[fixture condition is unmet\]/u,
    );
    expect(result.output).toContain('1 skipped');
  });

  it('runs the test in its declared lane when the condition holds', () => {
    const result = runLaneFixture({ lane: 'macos-latest', condition: true });

    expect(result.status, result.output).toBe(0);
    expect(result.output).toContain('1 passed');
  });
});
