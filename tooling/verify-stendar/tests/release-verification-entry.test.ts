import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { stageReleaseVerificationEntry } from '../src/release-verification-entry.js';
import { matching } from '../../../tests/matchers.js';

const dirs: string[] = [];

function temporaryDirectory(): string {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'verify-stendar-release-entry-')));
  dirs.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of dirs.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function writePackage(directory: string, name: string): void {
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    join(directory, 'package.json'),
    JSON.stringify({ name, version: '1.0.0', main: 'index.js' }),
  );
  writeFileSync(join(directory, 'index.js'), `module.exports = ${JSON.stringify(directory)};\n`);
}

function fakeWorkspace(dependencies: readonly string[]): string {
  const root = temporaryDirectory();
  const venue = join(root, 'tooling', 'verification-venue');
  mkdirSync(join(venue, 'dist'), { recursive: true });
  writeFileSync(
    join(venue, 'package.json'),
    JSON.stringify({
      name: '@stendar/verification-venue',
      type: 'module',
      dependencies: Object.fromEntries(dependencies.map((name) => [name, '1.0.0'])),
    }),
  );
  writeFileSync(join(venue, 'dist', 'entrypoint.js'), 'export {};\n');
  return root;
}

function fakeRelease(shipped: readonly string[]): {
  readonly root: string;
  readonly store: string;
} {
  const root = temporaryDirectory();
  const store = join(
    root,
    'lib',
    'cli',
    'node_modules',
    '.pnpm',
    'local-runtime@file',
    'node_modules',
  );
  writePackage(join(store, 'local-runtime'), 'local-runtime');
  for (const name of shipped) {
    const target = join(
      root,
      'lib',
      'cli',
      'node_modules',
      '.pnpm',
      `${name.replace('/', '+')}@1.0.0`,
      'node_modules',
      name,
    );
    writePackage(target, name);
    mkdirSync(dirname(join(store, name)), { recursive: true });
    symlinkSync(target, join(store, name));
  }
  symlinkSync(
    join(store, 'local-runtime'),
    join(root, 'lib', 'cli', 'node_modules', 'local-runtime'),
  );
  return { root, store };
}

describe('release verification entry staging', () => {
  it('stages the verification entry so each dependency it declares resolves to the copy that the release local-runtime loads, and launches it with the release bundled Node', () => {
    const dependencies = ['local-runtime', '@stendar/control', 'effect'];
    const workspace = fakeWorkspace(dependencies);
    const release = fakeRelease(['@stendar/control', 'effect']);
    const staging = temporaryDirectory();
    const staged = stageReleaseVerificationEntry({
      workspaceRoot: workspace,
      releaseRoot: release.root,
      stagingRoot: staging,
    });
    expect(staged.kind).toBe('ready');
    if (staged.kind !== 'ready') return;
    expect(staged.launch.command).toBe(join(release.root, 'node', 'bin', 'node'));
    const entry = staged.launch.args[0] ?? '';
    expect(realpathSync(entry).startsWith(staging)).toBe(true);
    const fromEntry = createRequire(realpathSync(entry));
    for (const name of dependencies) {
      expect(realpathSync(fromEntry.resolve(name))).toBe(
        realpathSync(createRequire(join(release.store, 'local-runtime', 'index.js')).resolve(name)),
      );
    }
  });

  it('refuses, naming the package, a release that ships no copy of a dependency the verification entry declares', () => {
    const workspace = fakeWorkspace(['local-runtime', 'zod']);
    const release = fakeRelease([]);
    expect(
      stageReleaseVerificationEntry({
        workspaceRoot: workspace,
        releaseRoot: release.root,
        stagingRoot: temporaryDirectory(),
      }),
    ).toEqual({
      kind: 'refused',
      detail: matching.stringMatching(
        /^the release ships no zod beside local-runtime, which the verification entry needs \(ENOENT/,
      ),
    });
  });
});
