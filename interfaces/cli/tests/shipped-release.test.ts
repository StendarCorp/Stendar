import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  packagedAddonPathIn,
  packagedAddons,
  readShippedSource,
  releaseAddonDirectory,
  releaseReadmeFile,
  shippedFilesAt,
  shippedFilesOfProgram,
} from '@stendar/control/resources/packaged';
import { unpackedRelease } from '../src/integration/release-stamp.js';
import { isolatedChildEnvironment } from '../../../tests/isolated-home.js';
import {
  fixtureAddonFile,
  releaseSourceAt,
  shippedFixtureFiles,
  unpackedReleaseTree,
} from './unpacked-release.js';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const scratch = (): string => {
  const root = mkdtempSync(path.join(tmpdir(), 'stendar-shipped-release-'));
  roots.push(root);
  return root;
};

const tree = (
  shape: { readonly omit?: readonly string[]; readonly extras?: readonly string[] } = {},
): string => unpackedReleaseTree({ root: scratch(), version: '0.1.0-beta.3', ...shape });

const programOf = (releaseRoot: string): string => path.join(releaseRoot, 'bin', 'stendar');

describe('the release a program belongs to', () => {
  it('is the folder above the bin folder it runs from when that folder holds every shipped path, whatever else sits beside them', () => {
    const releaseRoot = tree({ extras: ['notes.txt', 'documents/tax-2026.pdf'] });

    expect(shippedFilesOfProgram(programOf(releaseRoot))).toEqual({
      kind: 'release',
      root: releaseRoot,
    });
  });

  it('is no release for a program copied out of its bin folder, so the folder two levels above it never stands in for one', () => {
    const root = scratch();
    const program = path.join(root, 'copies', 'stendar');
    mkdirSync(path.join(root, releaseAddonDirectory), { recursive: true });

    expect(shippedFilesOfProgram(program)).toEqual({
      kind: 'not-a-release',
      detail: `${program} is not the bin/stendar of a release folder`,
    });
  });

  it.each(shippedFixtureFiles)('is no release when %s is missing, and names it', (missing) => {
    const releaseRoot = tree({ omit: [missing] });

    expect(shippedFilesAt(releaseRoot)).toEqual({
      kind: 'not-a-release',
      detail: `${path.join(releaseRoot, missing)} is missing`,
    });
  });

  it('is no release when a shipped path holds a directory in place of the file', () => {
    const releaseRoot = tree({ omit: [fixtureAddonFile] });
    mkdirSync(path.join(releaseRoot, fixtureAddonFile), { recursive: true });

    expect(shippedFilesAt(releaseRoot)).toEqual({
      kind: 'not-a-release',
      detail: `${path.join(releaseRoot, fixtureAddonFile)} is not a regular file`,
    });
  });

  it('is no release when a shipped file is a link, so a link to a file outside the release never passes for it', () => {
    const releaseRoot = tree({ omit: [fixtureAddonFile] });
    symlinkSync(path.join(scratch(), 'planted.node'), path.join(releaseRoot, fixtureAddonFile));

    expect(shippedFilesAt(releaseRoot)).toEqual({
      kind: 'not-a-release',
      detail: `${path.join(releaseRoot, fixtureAddonFile)} is not a regular file`,
    });
  });

  it('is no release when a command link points somewhere other than the program', () => {
    const link = 'bin/stendar-mcp-stdio';
    const releaseRoot = tree({ omit: [link] });
    symlinkSync('/usr/bin/env', path.join(releaseRoot, link));

    expect(shippedFilesAt(releaseRoot)).toEqual({
      kind: 'not-a-release',
      detail: `${path.join(releaseRoot, link)} links to /usr/bin/env, not stendar`,
    });
  });

  it('is no release, rather than a failure, when a shipped path cannot be read at all', () => {
    const loop = path.join(scratch(), 'loop');
    symlinkSync(loop, loop);

    expect(shippedFilesAt(loop)).toEqual({
      kind: 'not-a-release',
      detail: `${path.join(loop, 'bin')} cannot be read (ELOOP)`,
    });
  });
});

describe('the native addon a packaged program loads', () => {
  it('comes from the lib folder of the release the program belongs to', () => {
    const releaseRoot = tree();

    expect(
      packagedAddonPathIn(
        { kind: 'release', program: programOf(releaseRoot), shipped: shippedFilesAt(releaseRoot) },
        'peer-uid',
      ),
    ).toBe(path.join(releaseRoot, releaseAddonDirectory, packagedAddons['peer-uid'].file));
  });

  it('is refused for a program outside a release, so a lib folder planted beside it is never loaded', () => {
    const root = scratch();
    const program = path.join(root, 'copies', 'stendar');
    mkdirSync(path.join(root, releaseAddonDirectory), { recursive: true });

    expect(() =>
      packagedAddonPathIn(
        { kind: 'release', program, shipped: shippedFilesOfProgram(program) },
        'peer-uid',
      ),
    ).toThrow(`${program} cannot load ${packagedAddons['peer-uid'].file}`);
  });
});

describe('the unpacked release the running program installs', () => {
  const stamp = {
    kind: 'release',
    version: '0.1.0-beta.3',
    commit: '0123456789abcdef0123456789abcdef01234567',
  } as const;

  it('is the release folder the program belongs to, with the version its stamp names', () => {
    const releaseRoot = tree();

    expect(unpackedRelease(releaseSourceAt({ root: releaseRoot, stamp }))).toEqual({
      kind: 'release',
      root: releaseRoot,
      version: stamp.version,
      beta: 3,
    });
  });

  it('is no release when one shipped file is missing, and says which, not that the program runs outside a release', () => {
    const releaseRoot = tree({ omit: [releaseReadmeFile] });

    expect(unpackedRelease(releaseSourceAt({ root: releaseRoot, stamp }))).toEqual({
      kind: 'not-a-release',
      detail: `${path.join(releaseRoot, releaseReadmeFile)} is missing`,
    });
  });

  it('is no release for a program that runs from a source checkout, and names the checkout', () => {
    expect(unpackedRelease({ layout: { kind: 'source', root: '/work/stendar' }, stamp })).toEqual({
      kind: 'not-a-release',
      detail: '/work/stendar is a source checkout, not the bin directory of an unpacked release',
    });
  });
});

describe('the file an install reads out of a release', () => {
  const ownUid = process.getuid?.() ?? 0;

  it('reads the bytes of a regular file that the owner of the release owns', () => {
    const file = path.join(scratch(), 'notices.txt');
    writeFileSync(file, 'notices\n');

    expect(readShippedSource({ file, ownerUid: ownUid })).toEqual({
      kind: 'read',
      contents: Buffer.from('notices\n'),
    });
  });

  it('refuses a path that another program can write through while it reads, naming it', () => {
    const pipe = path.join(scratch(), 'pipe.node');
    execFileSync('mkfifo', [pipe], {
      env: { ...isolatedChildEnvironment(), PATH: process.env.PATH },
    });

    expect(readShippedSource({ file: pipe, ownerUid: ownUid })).toEqual({
      kind: 'refused',
      detail: `${pipe} is not a regular file`,
    });
  });

  it('refuses a file that another user owns, so a file linked in from outside the release is never read', () => {
    const file = path.join(scratch(), 'secret.node');
    writeFileSync(file, 'secret\n');

    expect(readShippedSource({ file, ownerUid: ownUid + 1 })).toEqual({
      kind: 'refused',
      detail: `${file} belongs to user ${String(ownUid)}, and the release belongs to user ${String(ownUid + 1)}`,
    });
  });
});
