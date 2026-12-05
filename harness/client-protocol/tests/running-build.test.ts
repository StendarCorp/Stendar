import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildRootOf, runningBuild } from '../src/installation.js';

describe('finding the build that a module belongs to', () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });
  const tree = (files: readonly string[]): string => {
    const root = mkdtempSync(path.join(tmpdir(), 'stendar-build-root-'));
    roots.push(root);
    for (const file of files) {
      mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      writeFileSync(path.join(root, file), '');
    }
    return root;
  };

  it('names an unpacked release by the release stamp of its command line package', () => {
    const root = tree(['lib/cli/release.json', 'lib/mcp/node_modules/@stendar/control/dist/x.js']);
    expect(buildRootOf(path.join(root, 'lib/mcp/node_modules/@stendar/control/dist'))).toEqual({
      build: 'release',
      root,
    });
  });

  it('names a checkout by its workspace file', () => {
    const root = tree(['pnpm-workspace.yaml', 'control/dist/lifecycle/x.js']);
    expect(buildRootOf(path.join(root, 'control/dist/lifecycle'))).toEqual({
      build: 'source',
      root,
    });
  });

  it('names a release by its stamp even when a deploy leaves a workspace file inside one of its packages', () => {
    const root = tree([
      'lib/cli/release.json',
      'lib/cli/pnpm-workspace.yaml',
      'lib/mcp/pnpm-workspace.yaml',
    ]);
    expect(buildRootOf(path.join(root, 'lib/mcp/dist/bin'))).toEqual({ build: 'release', root });
    expect(buildRootOf(path.join(root, 'lib/cli/dist/bin'))).toEqual({ build: 'release', root });
  });

  it('names a checkout kept inside a folder that holds a release stamp by its workspace file', () => {
    const root = tree(['lib/cli/release.json', 'work/stendar/pnpm-workspace.yaml']);
    expect(buildRootOf(path.join(root, 'work/stendar/control/dist'))).toEqual({
      build: 'source',
      root: path.join(root, 'work/stendar'),
    });
  });

  it('finds neither build for a module outside a release and a checkout', () => {
    const root = tree(['lib/x.js']);
    expect(buildRootOf(path.join(root, 'lib'))).toBeUndefined();
  });

  it('names a release unpacked inside a checkout by the release, the nearer of the two', () => {
    const root = tree(['pnpm-workspace.yaml', 'scratch/stendar/lib/cli/release.json']);
    expect(buildRootOf(path.join(root, 'scratch/stendar/lib/cli/dist'))).toEqual({
      build: 'release',
      root: path.join(root, 'scratch/stendar'),
    });
  });
});

describe('the build these tests run from', () => {
  it('is the source tree, so a daemon or command started from this checkout keeps off the installed release', () => {
    expect(runningBuild).toBe('source');
  });
});
