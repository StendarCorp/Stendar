import { readFileSync } from 'node:fs';
import { join, matchesGlob, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { enumerateWorkspacePackages } from '../../scripts/open-source/check-readiness-classifications.ts';
import { fieldOf } from '../../scripts/ci/unknown-fields.ts';
import { ruleFiles } from '../rule-owners.js';
import { lintWorkspaceFixture } from '../workspace-fixture.js';

const rule = 'release-entry-policy(no-module-await)';

const repositoryRoot = resolve(import.meta.dirname, '../..');

const releaseCommandPackages = ['@stendar/cli', '@stendar/mcp'];

const manifestOf = (directory: string): unknown =>
  JSON.parse(readFileSync(join(repositoryRoot, directory, 'package.json'), 'utf8'));

const deployedWorkspaceDirectories = (): readonly string[] => {
  const workspace = new Map(
    enumerateWorkspacePackages(
      repositoryRoot,
      readFileSync(join(repositoryRoot, 'pnpm-workspace.yaml'), 'utf8'),
    ).map((directory) => [String(fieldOf(manifestOf(directory), 'name')), directory]),
  );
  const deployed = new Set<string>();
  const pending = [...releaseCommandPackages];
  while (pending.length > 0) {
    const directory = workspace.get(pending.pop() ?? '');
    if (directory === undefined || deployed.has(directory)) continue;
    deployed.add(directory);
    pending.push(...Object.keys(fieldOf(manifestOf(directory), 'dependencies') ?? {}));
  }
  return [...deployed].toSorted();
};

const lintEntry = (parent: string, source: string) =>
  lintWorkspaceFixture({ parent, files: { 'entry.ts': `${source}\n` } });

describe('integration: a module the release program loads never awaits while it loads', () => {
  it.each([
    ['an awaited call', 'export const run = async () => 0;\nawait run();'],
    [
      'a for await loop',
      'export const lines = async function* () {\n  yield 1;\n};\nfor await (const line of lines()) {\n  void line;\n}',
    ],
    [
      'an await using declaration',
      'export const open = async () => ({ async [Symbol.asyncDispose]() {} });\nawait using held = await open();\nvoid held;',
    ],
  ])('rejects %s at the top level of a release module', (_name, source) => {
    const result = lintEntry('apps/local-runtime/src/composition', source);

    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain(rule);
  });

  it('accepts an await inside the async function that the module starts and whose failure it reports', () => {
    const result = lintEntry(
      'ai/mcp/src',
      [
        'const run = async (): Promise<number> => {',
        '  await Promise.resolve();',
        '  return 0;',
        '};',
        'void run().catch(() => {',
        '  process.exitCode = 1;',
        '});',
        'export const entry = true;',
      ].join('\n'),
    );

    expect(result.status, result.output).toBe(0);
  });

  it('leaves a repository tool that the release program never loads free to await while it loads', () => {
    const result = lintEntry(
      'tooling/verify-stendar/src',
      'export const run = async () => 0;\nawait run();',
    );

    expect(result.output).not.toContain(rule);
  });

  it('covers the source of every workspace package that the release deploys behind its commands', () => {
    const globs = ruleFiles('release-entry-policy/no-module-await');

    const uncovered = deployedWorkspaceDirectories().filter(
      (directory) => !globs.some((glob) => matchesGlob(`${directory}/src/entry.ts`, glob)),
    );

    expect(uncovered).toEqual([]);
  });
});
