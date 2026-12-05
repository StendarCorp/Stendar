import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const repositoryRoot = path.resolve(import.meta.dirname, '../../../..');
const workspaceRoots = [
  'ai',
  'apps',
  'control',
  'features',
  'harness',
  'interfaces',
  'internal',
  'scripts',
  'sdk',
  'tooling',
];
const skippedDirectories = new Set([
  '.git',
  '.generated',
  '.turbo',
  'coverage',
  'dist',
  'node_modules',
  'tests',
]);
const sourceExtensions = new Set(['.cjs', '.cts', '.js', '.mjs', '.mts', '.ts', '.tsx']);

const productionSources = (directory: string): readonly string[] =>
  readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const candidate = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      return skippedDirectories.has(entry.name) ? [] : productionSources(candidate);
    }
    return entry.isFile() &&
      sourceExtensions.has(path.extname(entry.name)) &&
      !/\.(test|spec)\.[cm]?[jt]sx?$/u.test(entry.name)
      ? [candidate]
      : [];
  });

describe('books exchange consequences callers', () => {
  it('name applyExchangeConsequences only in its books owner and in outcome recording', () => {
    const referencingFiles = workspaceRoots
      .map((root) => path.join(repositoryRoot, root))
      .filter((root) => existsSync(root))
      .flatMap((root) => productionSources(root))
      .filter((file) => readFileSync(file, 'utf8').includes('applyExchangeConsequences'))
      .map((file) => path.relative(repositoryRoot, file).split(path.sep).join('/'))
      .sort();

    expect(referencingFiles).toEqual([
      'control/src/books/assembly.ts',
      'control/src/coordination/outcome-recording.ts',
    ]);
  });
});
